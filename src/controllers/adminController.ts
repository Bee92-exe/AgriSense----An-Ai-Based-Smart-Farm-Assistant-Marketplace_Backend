import crypto from 'crypto';
import { Request, Response } from 'express';
import { Prisma, Role, UserStatus } from '../generated/prisma/client';
import prisma from '../config/db';
import { env } from '../config/env';
import { EgressBlockedError, assertPublicHttpUrl } from '../lib/egress';
import { AppError } from '../lib/errors';
import { hashPassword } from '../lib/password';
import {
  adminVendorInclude,
  platformUserSelect,
  toAdminVendor,
  toPlatformUser,
} from '../lib/serializers';
import type { AuthRequest } from '../middleware/authMiddleware';
import type {
  AdminResetPasswordInput,
  AdminUserStatusInput,
} from '../validation/admin';
import { startNewsIngest } from '../services/newsIngest';
import { toWireOrder } from './orderController';

const VENDOR_STATUSES = ['pending', 'verified', 'rejected', 'suspended'] as const;
const USER_ROLES = ['farmer', 'vendor', 'expert', 'admin'] as const;
const USER_STATUSES = ['active', 'pending', 'suspended', 'removed'] as const;

function stringParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function actor(req: AuthRequest) {
  if (!req.user) throw new AppError(401, 'unauthenticated', 'Authentication required');
  return req.user;
}

function targetId(req: Request): string {
  return String(req.params.id);
}

async function findVendorOrThrow(id: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { id },
    include: adminVendorInclude,
  });
  if (!vendor) throw new AppError(404, 'not_found', 'Vendor not found');
  return vendor;
}

export const listVendors = async (req: Request, res: Response): Promise<void> => {
  const status = stringParam(req.query.status);
  if (status && !VENDOR_STATUSES.includes(status as (typeof VENDOR_STATUSES)[number])) {
    throw new AppError(400, 'validation_error', 'Unknown vendor status');
  }

  const vendors = await prisma.vendor.findMany({
    where: status ? { verificationStatus: status.toUpperCase() } : {},
    include: adminVendorInclude,
    take: 200,
  });

  // Newest applications first. Sorting in memory avoids relying on relation
  // ordering support, which differs between Prisma versions.
  vendors.sort((a, b) => b.user.createdAt.getTime() - a.user.createdAt.getTime());

  res.status(200).json({
    success: true,
    vendors: vendors.map((vendor) => toAdminVendor(vendor)),
  });
};

export const verifyVendor = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);
  const vendor = await findVendorOrThrow(id);

  const updated = await prisma.$transaction(async (tx) => {
    const next = await tx.vendor.update({
      where: { id },
      data: { verificationStatus: 'VERIFIED' },
      include: adminVendorInclude,
    });

    await tx.user.update({
      where: { id: vendor.userId },
      data: { status: UserStatus.ACTIVE },
    });

    await tx.adminAuditLog.create({
      data: {
        actorId: admin.id,
        action: 'vendor.verify',
        targetType: 'vendor',
        targetId: id,
        message: `${admin.name} approved vendor ${vendor.shopName}`,
      },
    });

    return next;
  });

  res.status(200).json({ success: true, vendor: toAdminVendor(updated) });
};

export const rejectVendor = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);
  const { reason } = req.body as { reason: string };
  const vendor = await findVendorOrThrow(id);

  const updated = await prisma.$transaction(async (tx) => {
    const next = await tx.vendor.update({
      where: { id },
      data: { verificationStatus: 'REJECTED' },
      include: adminVendorInclude,
    });

    await tx.user.update({
      where: { id: vendor.userId },
      data: { status: UserStatus.REMOVED, tokenVersion: { increment: 1 } },
    });
    await tx.refreshToken.updateMany({
      where: { userId: vendor.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await tx.adminAuditLog.create({
      data: {
        actorId: admin.id,
        action: 'vendor.reject',
        targetType: 'vendor',
        targetId: id,
        reason,
        message: `${admin.name} rejected vendor ${vendor.shopName}: ${reason}`,
      },
    });

    return next;
  });

  res.status(200).json({ success: true, vendor: toAdminVendor(updated, reason) });
};

export const suspendVendor = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);
  const { reason } = req.body as { reason: string };
  const vendor = await findVendorOrThrow(id);

  const updated = await prisma.$transaction(async (tx) => {
    const next = await tx.vendor.update({
      where: { id },
      data: { verificationStatus: 'SUSPENDED' },
      include: adminVendorInclude,
    });

    await tx.user.update({
      where: { id: vendor.userId },
      data: { status: UserStatus.SUSPENDED, tokenVersion: { increment: 1 } },
    });
    await tx.refreshToken.updateMany({
      where: { userId: vendor.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await tx.adminAuditLog.create({
      data: {
        actorId: admin.id,
        action: 'vendor.suspend',
        targetType: 'vendor',
        targetId: id,
        reason,
        message: `${admin.name} suspended vendor ${vendor.shopName}: ${reason}`,
      },
    });

    return next;
  });

  res.status(200).json({ success: true, vendor: toAdminVendor(updated, reason) });
};

export const listUsers = async (req: Request, res: Response): Promise<void> => {
  const role = stringParam(req.query.role);
  const status = stringParam(req.query.status);
  const query = stringParam(req.query.query);

  if (role && !USER_ROLES.includes(role as (typeof USER_ROLES)[number])) {
    throw new AppError(400, 'validation_error', 'Unknown role');
  }
  if (status && !USER_STATUSES.includes(status as (typeof USER_STATUSES)[number])) {
    throw new AppError(400, 'validation_error', 'Unknown account status');
  }

  const where: Prisma.UserWhereInput = {};
  if (role) where.role = role.toUpperCase() as Role;
  if (status) where.status = status.toUpperCase() as UserStatus;
  if (query) {
    where.OR = [
      { name: { contains: query, mode: 'insensitive' } },
      { mobileNumber: { contains: query } },
    ];
  }

  const users = await prisma.user.findMany({
    where,
    select: platformUserSelect,
    orderBy: { createdAt: 'desc' },
    take: 200,
  });

  res.status(200).json({
    success: true,
    users: users.map((user) => toPlatformUser(user)),
  });
};

export const setUserStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);
  const { status, reason } = req.body as AdminUserStatusInput;

  if (id === admin.id) {
    throw new AppError(400, 'cannot_modify_self', 'You cannot change your own account status');
  }

  const target = await prisma.user.findUnique({
    where: { id },
    select: { id: true, name: true, role: true, status: true },
  });
  if (!target) throw new AppError(404, 'not_found', 'Account not found');

  if (target.role === Role.ADMIN && status !== 'active') {
    const otherActiveAdmins = await prisma.user.count({
      where: { role: Role.ADMIN, status: UserStatus.ACTIVE, id: { not: id } },
    });
    if (otherActiveAdmins === 0) {
      throw new AppError(400, 'last_admin', 'At least one active administrator must remain');
    }
  }

  const nextStatus = status.toUpperCase() as UserStatus;
  const revokeSessions = status === 'suspended' || status === 'removed';

  const updated = await prisma.$transaction(async (tx) => {
    const next = await tx.user.update({
      where: { id },
      data: {
        status: nextStatus,
        ...(revokeSessions ? { tokenVersion: { increment: 1 } } : {}),
      },
      select: platformUserSelect,
    });

    if (revokeSessions) {
      await tx.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }

    if (target.role === Role.VENDOR) {
      const verificationStatus =
        status === 'active'
          ? 'VERIFIED'
          : status === 'pending'
            ? 'PENDING'
            : status === 'removed'
              ? 'REJECTED'
              : 'SUSPENDED';
      await tx.vendor.updateMany({
        where: { userId: id },
        data: { verificationStatus },
      });
    } else if (target.role === Role.EXPERT) {
      await tx.expert.updateMany({
        where: { userId: id },
        data: { verified: status === 'active' },
      });
    }

    await tx.adminAuditLog.create({
      data: {
        actorId: admin.id,
        action: 'user.status',
        targetType: 'user',
        targetId: id,
        reason: reason ?? null,
        message: `${admin.name} set ${target.name} (${target.role.toLowerCase()}) to ${status}${
          reason ? `: ${reason}` : ''
        }`,
      },
    });

    return next;
  });

  res.status(200).json({
    success: true,
    user: toPlatformUser(updated, reason ?? null),
  });
};

export const listLogs = async (req: Request, res: Response): Promise<void> => {
  const type = stringParam(req.query.type);
  if (type && type !== 'audit') {
    // System, collection, voice and AI logs are separate work; returning an
    // empty audit list is truthful rather than inventing lines.
    res.status(200).json({ success: true, logs: [] });
    return;
  }

  const logs = await prisma.adminAuditLog.findMany({
    orderBy: { createdAt: 'desc' },
    take: 100,
  });

  res.status(200).json({
    success: true,
    logs: logs.map((entry) => ({
      id: entry.id,
      type: 'audit',
      message: entry.message,
      at: entry.createdAt.toISOString(),
    })),
  });
};

export const listProducts = async (req: Request, res: Response): Promise<void> => {
  const products = await prisma.product.findMany({
    include: { vendor: { include: { user: { select: { name: true } } } } },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });

  res.status(200).json({
    success: true,
    products: products.map((product) => ({
      id: product.id,
      name: product.name,
      shop_name: product.vendor.shopName,
      category: product.category,
      price: Math.round(product.price),
      stock: product.stockLevel,
      hidden: product.hidden,
    })),
  });
};

/**
 * Orders across every shop. The console had an orders tab wired to a local empty
 * list, so an admin watching a delivery had no way to see the status a vendor
 * had just set. Read-only by design: buying and fulfilment belong to the farmer
 * and the vendor, and an admin there would be a third writer on one order.
 */
export const listOrders = async (_req: AuthRequest, res: Response): Promise<void> => {
  const orders = await prisma.order.findMany({
    include: {
      details: {
        include: {
          product: {
            include: { vendor: { include: { user: { select: { name: true } } } } },
          },
        },
      },
      vendor: { include: { user: { select: { name: true } } } },
      events: { orderBy: { at: 'asc' } },
      user: { select: { name: true, mobileNumber: true } },
    },
    orderBy: { orderDate: 'desc' },
    take: 200,
  });

  res.status(200).json({
    success: true,
    orders: orders.map((order) => ({
      ...toWireOrder(order),
      buyer_name: order.user?.name ?? '',
      buyer_mobile: order.user?.mobileNumber ?? '',
    })),
  });
};


/**
 * GET /api/admin/auction — the produce auction as the platform sees it.
 *
 * The panel showed shop orders and product listings but nothing about the
 * auction, which is where a farmer's harvest actually turns into money: an
 * admin could not tell whether the market was working, or see a lot that had
 * been sitting unsold for three days.
 *
 * Read-only, like the order feed beside it. Settlement, bidding and withdrawal
 * belong to the farmer, the vendor and the clock; the one write an admin has
 * (`adminRemoveLot`) stays on its own route.
 */
export const listAuction = async (_req: AuthRequest, res: Response): Promise<void> => {
  const now = new Date();
  // Dhaka midnight as an instant: shift the clock forward by the offset, cut it
  // to midnight, then shift back. Subtracting first and adding afterwards — the
  // order this had — truncates the wrong instant, so at 08:00Z it produced 06:00Z
  // (noon in Dhaka) and everything sold before noon fell out of "today".
  const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
  const dhakaClock = new Date(now.getTime() + DHAKA_OFFSET_MS);
  dhakaClock.setUTCHours(0, 0, 0, 0);
  const dayStart = new Date(dhakaClock.getTime() - DHAKA_OFFSET_MS);

  const [live, soldToday, gmv, recentSales, stalled] = await Promise.all([
    prisma.cropLot.count({ where: { status: 'ACTIVE', expiresAt: { gt: now } } }),
    prisma.cropSale.count({ where: { createdAt: { gte: dayStart } } }),
    prisma.cropSale.aggregate({ _sum: { total: true, quantityKg: true }, _count: { _all: true } }),
    prisma.cropSale.findMany({
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: {
        lot: { select: { title: true, district: true } },
        farmer: { include: { user: { select: { name: true } } } },
        vendor: { include: { user: { select: { name: true } } } },
      },
    }),
    // A lot with no bid that is close to its three days is the one an admin may
    // want to look at before it disappears on its own.
    prisma.cropLot.findMany({
      where: { status: 'ACTIVE', currentBidderId: null, expiresAt: { gt: now } },
      orderBy: { expiresAt: 'asc' },
      take: 10,
      include: {
        farmer: { include: { user: { select: { name: true } } } },
      },
    }),
  ]);

  res.status(200).json({
    success: true,
    auction: {
      live_lots: live,
      sold_today: soldToday,
      total_sales: gmv._count._all,
      total_value: Math.round(gmv._sum.total ?? 0),
      total_maund: Math.round(((gmv._sum.quantityKg ?? 0) / 40) * 10) / 10,
    },
    recent_sales: recentSales.map((sale) => ({
      id: sale.id,
      title: sale.lot.title,
      district: sale.lot.district,
      farmer_name: sale.farmer.user.name,
      buyer_name: sale.vendor.user.name,
      total: Math.round(sale.total),
      rate_per_maund: Math.round(sale.ratePerMaund),
      quantity_maund: Math.round((sale.quantityKg / 40) * 10) / 10,
      at: sale.createdAt.toISOString(),
    })),
    awaiting_bids: stalled.map((lot) => ({
      id: lot.id,
      title: lot.title,
      district: lot.district,
      farmer_name: lot.farmer.user.name,
      asking_price_per_maund: Math.round(lot.askingPricePerMaund),
      expires_at: lot.expiresAt.toISOString(),
    })),
  });
};

/**
 * Issues a one-time temporary password for an account.
 *
 * Only the hash is stored: the plaintext is returned exactly once so the admin
 * can hand it to the owner, and never appears in the database, the audit log or
 * the server output. Every existing session for that account is revoked, and
 * the action is recorded against the admin who performed it.
 */
export const resetUserPassword = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);
  const { reason } = req.body as AdminResetPasswordInput;

  if (id === admin.id) {
    throw new AppError(
      400,
      'cannot_modify_self',
      'Change your own password from your profile',
      undefined,
      'নিজের পাসওয়ার্ড বদলাতে প্রোফাইল স্ক্রিন ব্যবহার করুন।',
    );
  }

  const target = await prisma.user.findUnique({
    where: { id },
    select: { id: true, name: true, role: true },
  });
  if (!target) throw new AppError(404, 'not_found', 'Account not found');

  // 16 characters with upper, lower, digit and symbol, so it satisfies the same
  // policy the app enforces on registration.
  const temporaryPassword = `Ag${crypto.randomBytes(9).toString('base64url')}9!`;
  const passwordHash = await hashPassword(temporaryPassword);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id },
      data: {
        passwordHash,
        passwordChangedAt: new Date(),
        tokenVersion: { increment: 1 },
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    });

    await tx.refreshToken.updateMany({
      where: { userId: id, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await tx.adminAuditLog.create({
      data: {
        actorId: admin.id,
        action: 'user.reset_password',
        targetType: 'user',
        targetId: id,
        reason: reason ?? null,
        message: `${admin.name} reset the password of ${target.name} (${target.role.toLowerCase()})${
          reason ? `: ${reason}` : ''
        }`,
      },
    });
  });

  res.status(200).json({ success: true, temporary_password: temporaryPassword });
};

export const overview = async (_req: Request, res: Response): Promise<void> => {
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000);
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);

  const settings = await platformSettings();

  const [gmv, orders30, activeUsers, newUsers7, pendingVendors, pendingUsers, vendors, draftNews, failingSources] =
    await Promise.all([
      prisma.order.aggregate({
        _sum: { totalAmount: true },
        where: {
          orderDate: { gte: thirtyDaysAgo },
          status: { notIn: ['CANCELLED', 'REJECTED'] },
        },
      }),
      prisma.order.count({
        where: {
          orderDate: { gte: thirtyDaysAgo },
          status: { notIn: ['CANCELLED', 'REJECTED'] },
        },
      }),
      prisma.user.count({ where: { status: UserStatus.ACTIVE } }),
      prisma.user.count({ where: { createdAt: { gte: sevenDaysAgo } } }),
      prisma.vendor.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.user.count({ where: { status: UserStatus.PENDING } }),
      prisma.vendor.count(),
      // Content waiting for a human, and sources whose last run failed: both are
      // work the console exists to surface, so they are counted rather than
      // reported as a constant zero.
      prisma.newsItem.count({ where: { status: 'DRAFT' } }),
      prisma.newsSource.count({ where: { active: true, lastRunOk: false } }),
    ]);

  const week = await Promise.all(
    Array.from({ length: 7 }, async (_, index) => {
      const start = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() - (6 - index),
      );
      const end = new Date(start.getTime() + 86_400_000);
      const total = await prisma.order.aggregate({
        _sum: { totalAmount: true },
        where: {
          orderDate: { gte: start, lt: end },
          status: { notIn: ['CANCELLED', 'REJECTED'] },
        },
      });
      return {
        day: start.toISOString(),
        value: Math.round(total._sum.totalAmount ?? 0),
      };
    }),
  );

  res.status(200).json({
    success: true,
    overview: {
      gmv30: Math.round(gmv._sum.totalAmount ?? 0),
      // There is no commission column on an order, so this is the configured
      // rate applied to the same thirty-day GMV the card shows beside it — not
      // an independently measured figure.
      commission30: Math.round(
        ((gmv._sum.totalAmount ?? 0) * settings.commissionPercent) / 100,
      ),
      activeUsers,
      newUsers7,
      orders30,
      pendingApprovals: pendingVendors + pendingUsers,
      openIssues: draftNews + failingSources,
      vendors,
      week,
    },
  });
};

// ---------------------------------------------------------------------------
// Moderation and collection console
// ---------------------------------------------------------------------------

const SOURCE_TYPES = ['government', 'research', 'news_portal'] as const;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOUR_MS = 3_600_000;

/**
 * The single settings row.
 *
 * `upsert` rather than a read-then-create: the first console request creates it,
 * and two requests racing there must not produce two rows.
 */
function platformSettings() {
  return prisma.platformSetting.upsert({
    where: { id: 'singleton' },
    create: {},
    update: {},
  });
}

/**
 * Whether a URL is read as a feed or as a listing page.
 *
 * The console only collects a name, a URL and a display type, so the format is
 * derived rather than asked for: a feed path ends in a feed, and everything else
 * is a page that has to be crawled. Krishi Barta publishes no feed of any kind
 * (`/feed`, `/rss`, `/rss.xml` and `/feed.xml` all 404), which is why its URL is
 * a category page.
 */
function inferSourceFormat(url: string): 'rss' | 'scrape' {
  try {
    const path = new URL(url).pathname.toLowerCase().replace(/\/+$/, '');
    return /(^|\/)(feed|rss|atom)$|\.(xml|rss|atom)$/.test(path) ? 'rss' : 'scrape';
  } catch {
    return 'rss';
  }
}

/// A URL without its query string, for anything written to the audit log.
function redactUrl(value: string): string {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return value;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Copies the configured feeds into the table the console edits.
 *
 * The env vars stay the deploy-time default; the table is the runtime truth. An
 * admin who has saved even one source is not overridden, which is why this only
 * runs while the table is empty.
 */
async function seedSourcesFromEnv(): Promise<void> {
  // Once, not whenever the table happens to be empty: an admin who removes a
  // source it dislikes must not find it back on the next page load.
  const settings = await platformSettings();
  if (settings.sourcesSeeded) return;

  const feeds = env.RSS_FEEDS.split(',').map((url) => url.trim()).filter(Boolean);
  const listings = env.NEWS_SCRAPE_URLS.split(',').map((url) => url.trim()).filter(Boolean);
  if (feeds.length === 0 && listings.length === 0) {
    await prisma.platformSetting.update({
      where: { id: 'singleton' },
      data: { sourcesSeeded: true },
    });
    return;
  }

  await prisma.newsSource.createMany({
    data: [
      ...feeds.map((url) => ({
        name: hostOf(url),
        url,
        type: 'news_portal',
        // `RSS_FEEDS` holds feeds by definition. Inferring from the path got
        // `?feed=rss2` wrong — it stored `scrape`, and the collector then sent
        // an RSS document to the HTML listing parser and imported nothing.
        format: 'rss' as string,
      })),
      ...listings.map((url) => ({
        name: 'কৃষি বার্তা ২৪',
        url,
        type: 'news_portal',
        format: 'scrape' as string,
      })),
    ],
  });

  await prisma.platformSetting.update({
    where: { id: 'singleton' },
    data: { sourcesSeeded: true },
  });
}

function toWireSource(source: {
  id: string;
  name: string;
  url: string;
  type: string;
  active: boolean;
  lastRunAt: Date | null;
  lastRunOk: boolean | null;
  lastError: string | null;
  itemsLastRun: number;
}) {
  return {
    id: source.id,
    name: source.name,
    url: source.url,
    type: source.type,
    active: source.active,
    last_run_at: source.lastRunAt?.toISOString() ?? null,
    last_run_ok: source.lastRunOk,
    last_error: source.lastError,
    items_last_run: source.itemsLastRun,
  };
}

async function audit(
  adminId: string,
  action: string,
  targetType: string,
  /// Null for a platform-wide action, which has no single row to point at.
  targetId: string | null,
  message: string,
): Promise<void> {
  await prisma.adminAuditLog.create({
    data: { actorId: adminId, action, targetType, targetId, message },
  });
}

export const listSources = async (_req: Request, res: Response): Promise<void> => {
  await seedSourcesFromEnv();

  const sources = await prisma.newsSource.findMany({ orderBy: { createdAt: 'asc' } });
  res.status(200).json({ success: true, sources: sources.map(toWireSource) });
};

export const saveSource = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const body = (req.body ?? {}) as Record<string, unknown>;

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  const requestedType = typeof body.type === 'string' ? body.type.trim() : '';
  const type = (SOURCE_TYPES as readonly string[]).includes(requestedType)
    ? requestedType
    : 'news_portal';
  const active = body.active !== false;

  if (name.length === 0 || name.length > 160) {
    throw new AppError(400, 'validation_error', 'A source needs a name', [
      { field: 'name', message: 'A source needs a name', message_bn: 'উৎসের নাম দিন।' },
    ]);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AppError(400, 'validation_error', 'The source URL is not a URL', [
      { field: 'url', message: 'The source URL is not a URL', message_bn: 'সঠিক ঠিকানা দিন।' },
    ]);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(400, 'validation_error', 'Only http and https sources are read');
  }

  // The collector fetches this server-side, so the destination is the admin's to
  // choose and the server's network is what reaches it. Loopback, private ranges
  // and cloud metadata are refused here, at the point the address is entered,
  // rather than discovered later in the logs.
  try {
    await assertPublicHttpUrl(url);
  } catch (error) {
    if (error instanceof EgressBlockedError) {
      throw new AppError(400, 'validation_error', 'That address cannot be read from the server', [
        { field: 'url', message: 'That address cannot be read from the server' },
      ], 'এই ঠিকানা সার্ভার থেকে পড়া যাবে না।');
    }
    throw error;
  }

  const format = inferSourceFormat(url);
  const id = typeof body.id === 'string' ? body.id : '';
  const existing = UUID_PATTERN.test(id)
    ? await prisma.newsSource.findUnique({ where: { id } })
    : null;

  const saved = existing
    ? await prisma.newsSource.update({
        where: { id: existing.id },
        // Re-deriving the format on edit is deliberate: pointing an existing
        // feed row at a category page must change how it is read.
        data: { name, url, type, format, active },
      })
    : await prisma.newsSource.create({ data: { name, url, type, format, active } });

  await audit(
    admin.id,
    existing ? 'news.source.update' : 'news.source.create',
    'news_source',
    saved.id,
    // Query strings on a feed URL often carry an access token. The audit log is
    // read by people who do not need it, so only the origin and path are kept.
    `${admin.name} ${existing ? 'updated' : 'added'} news source ${name} (${redactUrl(url)})`,
  );

  res.status(existing ? 200 : 201).json({ success: true, source: toWireSource(saved) });
};

export const setSourceActive = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);
  const { active } = req.body as { active?: unknown };
  if (typeof active !== 'boolean') {
    throw new AppError(400, 'validation_error', '`active` must be true or false');
  }

  const source = await prisma.newsSource.findUnique({ where: { id } });
  if (!source) throw new AppError(404, 'not_found', 'News source not found');

  const updated = await prisma.newsSource.update({ where: { id }, data: { active } });
  await audit(
    admin.id,
    'news.source.active',
    'news_source',
    id,
    `${admin.name} ${active ? 'resumed' : 'paused'} news source ${source.name}`,
  );

  res.status(200).json({ success: true, source: toWireSource(updated) });
};

export const removeSource = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);

  const source = await prisma.newsSource.findUnique({ where: { id } });
  if (!source) throw new AppError(404, 'not_found', 'News source not found');

  await prisma.newsSource.delete({ where: { id } });
  await audit(
    admin.id,
    'news.source.remove',
    'news_source',
    id,
    `${admin.name} removed news source ${source.name}`,
  );

  res.status(204).send();
};

/**
 * The collector's schedule as the console shows it.
 *
 * `next_run_at` is the last run plus the interval, or now when that has already
 * passed — the same arithmetic the scheduler uses, so the two cannot disagree.
 */
export const getSchedule = async (_req: Request, res: Response): Promise<void> => {
  const settings = await platformSettings();
  const last = await prisma.newsSource.aggregate({ _max: { lastRunAt: true } });
  const base = last._max.lastRunAt?.getTime() ?? Date.now();
  const due = base + settings.collectionIntervalHours * HOUR_MS;

  res.status(200).json({
    success: true,
    schedule: {
      interval_hours: settings.collectionIntervalHours,
      enabled: settings.collectionEnabled,
      next_run_at: new Date(Math.max(due, Date.now())).toISOString(),
    },
  });
};

export const setSchedule = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const interval = Number(body.interval_hours);
  const enabled = body.enabled;
  if (!Number.isInteger(interval) || interval < 1 || interval > 24) {
    throw new AppError(400, 'validation_error', 'The interval must be 1-24 hours');
  }
  if (typeof enabled !== 'boolean') {
    throw new AppError(400, 'validation_error', '`enabled` must be true or false');
  }

  await platformSettings();
  await prisma.platformSetting.update({
    where: { id: 'singleton' },
    data: { collectionIntervalHours: interval, collectionEnabled: enabled },
  });

  await audit(
    admin.id,
    'news.schedule',
    'platform',
    null,
    `${admin.name} set collection to every ${interval}h, ${enabled ? 'enabled' : 'paused'}`,
  );

  res.status(200).json({
    success: true,
    schedule: {
      interval_hours: interval,
      enabled,
      next_run_at: new Date(Date.now() + interval * HOUR_MS).toISOString(),
    },
  });
};
/**
 * Starts a collection run now.
 *
 * The run itself is not awaited: it is throttled per publisher and can take half
 * a minute, which is longer than the console's request should be held open. The
 * returned log line records that it started, and a second call while one is in
 * flight says so instead of queueing another.
 */
export const runCollectionNow = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  await seedSourcesFromEnv();

  const started = startNewsIngest('admin');
  const message = started
    ? `${admin.name} started a news collection run`
    : `A news collection run was already in flight when ${admin.name} asked for another`;

  const log = await prisma.adminAuditLog.create({
    data: {
      actorId: admin.id,
      action: 'news.collect',
      targetType: 'platform',
      targetId: null,
      message,
    },
  });

  res.status(started ? 202 : 200).json({
    success: true,
    started,
    log: {
      id: log.id,
      type: 'audit',
      message: log.message,
      at: log.createdAt.toISOString(),
    },
  });
};

export const getSettings = async (_req: Request, res: Response): Promise<void> => {
  const settings = await platformSettings();
  res.status(200).json({
    success: true,
    settings: {
      commission_percent: settings.commissionPercent,
      auto_approve_farmers: settings.autoApproveFarmers,
      maintenance: settings.maintenance,
      support_phone: settings.supportPhone,
      broadcast_banner: settings.broadcastBanner,
    },
  });
};

export const saveSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const body = (req.body ?? {}) as Record<string, unknown>;

  const commission = Number(body.commission_percent ?? 0);
  if (!Number.isInteger(commission) || commission < 0 || commission > 50) {
    throw new AppError(400, 'validation_error', 'Commission must be 0-50 percent');
  }
  const supportPhone = typeof body.support_phone === 'string' ? body.support_phone.trim() : '';
  if (supportPhone.length > 30) {
    throw new AppError(400, 'validation_error', 'The support number is too long');
  }
  const broadcastBanner =
    typeof body.broadcast_banner === 'string' ? body.broadcast_banner.trim() : '';
  if (broadcastBanner.length > 500) {
    throw new AppError(400, 'validation_error', 'The banner is too long');
  }

  const data = {
    commissionPercent: commission,
    autoApproveFarmers: body.auto_approve_farmers === true,
    maintenance: body.maintenance === true,
    supportPhone,
    broadcastBanner,
  };

  await platformSettings();
  const saved = await prisma.platformSetting.update({ where: { id: 'singleton' }, data });

  await audit(
    admin.id,
    'platform.settings',
    'platform',
    null,
    `${admin.name} updated platform settings (commission ${commission}%)`,
  );

  res.status(200).json({
    success: true,
    settings: {
      commission_percent: saved.commissionPercent,
      auto_approve_farmers: saved.autoApproveFarmers,
      maintenance: saved.maintenance,
      support_phone: saved.supportPhone,
      broadcast_banner: saved.broadcastBanner,
    },
  });
};
/** Published and draft news, newest first, for the moderation list. */
export const listContent = async (_req: Request, res: Response): Promise<void> => {
  const items = await prisma.newsItem.findMany({
    orderBy: { createdAt: 'desc' },
    take: 200,
    select: {
      id: true,
      titleBn: true,
      status: true,
      publishedAt: true,
      createdAt: true,
      hidden: true,
      verifiedBy: true,
      sourceName: true,
    },
  });

  res.status(200).json({
    success: true,
    items: items.map((item) => ({
      id: item.id,
      title: item.titleBn,
      author: item.verifiedBy ?? item.sourceName,
      kind: 'news',
      status: item.status.toLowerCase(),
      published_at: (item.publishedAt ?? item.createdAt).toISOString(),
      hidden: item.hidden,
    })),
  });
};

/**
 * Takes an item off the farmer feed, or puts it back.
 *
 * Publishing is a separate state: a hidden published item stays published but
 * stops appearing, and unhiding restores it without a second publish step.
 */
export const setContentHidden = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);
  const { hidden } = req.body as { hidden?: unknown };
  if (typeof hidden !== 'boolean') {
    throw new AppError(400, 'validation_error', '`hidden` must be true or false');
  }

  const item = await prisma.newsItem.findUnique({ where: { id } });
  if (!item) throw new AppError(404, 'not_found', 'News item not found');

  const updated = await prisma.newsItem.update({ where: { id }, data: { hidden } });
  await audit(
    admin.id,
    hidden ? 'news.hide' : 'news.unhide',
    'news',
    id,
    `${admin.name} ${hidden ? 'took down' : 'restored'} "${item.titleBn.slice(0, 80)}"`,
  );

  res.status(200).json({
    success: true,
    item: {
      id: updated.id,
      title: updated.titleBn,
      author: updated.verifiedBy ?? updated.sourceName,
      kind: 'news',
      status: updated.status.toLowerCase(),
      published_at: (updated.publishedAt ?? updated.createdAt).toISOString(),
      hidden: updated.hidden,
    },
  });
};

export const setProductHidden = async (req: AuthRequest, res: Response): Promise<void> => {
  const admin = actor(req);
  const id = targetId(req);
  const { hidden } = req.body as { hidden?: unknown };
  if (typeof hidden !== 'boolean') {
    throw new AppError(400, 'validation_error', '`hidden` must be true or false');
  }

  const product = await prisma.product.findUnique({
    where: { id },
    include: { vendor: { include: { user: { select: { name: true } } } } },
  });
  if (!product) throw new AppError(404, 'not_found', 'Product not found');

  const updated = await prisma.product.update({ where: { id }, data: { hidden } });
  await audit(
    admin.id,
    hidden ? 'product.hide' : 'product.unhide',
    'product',
    id,
    `${admin.name} ${hidden ? 'took down' : 'restored'} listing ${product.name}`,
  );

  res.status(200).json({
    success: true,
    product: {
      id: updated.id,
      name: updated.name,
      shop_name: product.vendor.shopName,
      category: updated.category,
      price: Math.round(updated.price),
      stock: updated.stockLevel,
      hidden: updated.hidden,
    },
  });
};
