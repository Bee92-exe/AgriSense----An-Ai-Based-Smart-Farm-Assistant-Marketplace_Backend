import crypto from 'crypto';
import request from 'supertest';
import { Role, UserStatus } from '../src/generated/prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import app from '../src/app';
import prisma from '../src/config/db';
import { hashPassword } from '../src/lib/password';
import { normalizeMobile } from '../src/lib/phone';
import { settleDueLots } from '../src/services/produceAuction';

/**
 * The live auction grid is "open lots, then the day's sales". A lot that just
 * sold keeps its card for twenty-four hours so the closing price is visible,
 * and only then becomes history. These cases pin that boundary, because it is
 * the difference between "the app forgot my sale" and "the app still offers a
 * lot that is gone".
 */

const PASSWORD = 'Auct10nFeed!23';
const HOUR_MS = 60 * 60 * 1000;

const createdUserIds: string[] = [];
const createdLotIds: string[] = [];

let farmerToken = '';
let winnerToken = '';
let loserToken = '';
let farmerId = '';
let winnerVendorId = '';
let loserVendorId = '';
/** The winning account's own name — what `buyer_name` carries on the wire. */
let winnerName = '';

function nextMobile(): string {
  const digits = crypto.randomInt(0, 100_000_000).toString().padStart(8, '0');
  return `018${digits}`;
}

async function createAccount(role: Role) {
  const mobile = normalizeMobile(nextMobile());
  if (!mobile) throw new Error('Test mobile number is invalid');
  const user = await prisma.user.create({
    data: {
      name: `${role} Feed Test`,
      mobileNumber: mobile,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      location: 'ঢাকা',
    },
    select: { id: true, mobileNumber: true, name: true },
  });
  createdUserIds.push(user.id);
  return user;
}

async function login(mobileNumber: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ mobile: mobileNumber, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.access as string;
}

async function createLot(options: {
  title: string;
  status: 'ACTIVE' | 'SOLD' | 'EXPIRED' | 'WITHDRAWN';
  soldAt?: Date;
  expiresAt?: Date;
}): Promise<string> {
  const lot = await prisma.cropLot.create({
    data: {
      farmerId,
      crop: 'rice',
      title: options.title,
      quantityKg: 120,
      askingPricePerMaund: 1200,
      district: 'ঢাকা',
      status: options.status,
      expiresAt: options.expiresAt ?? new Date(Date.now() + 2 * 24 * HOUR_MS),
      ...(options.soldAt
        ? {
            soldAt: options.soldAt,
            soldPricePerMaund: 1400,
            buyerVendorId: winnerVendorId,
          }
        : {}),
    },
    select: { id: true },
  });
  createdLotIds.push(lot.id);

  if (options.soldAt) {
    await prisma.cropSale.create({
      data: {
        lotId: lot.id,
        farmerId,
        vendorId: winnerVendorId,
        quantityKg: 120,
        ratePerMaund: 1400,
        total: 4200,
        createdAt: options.soldAt,
      },
    });
  }
  return lot.id;
}

async function auctionFeed(token: string) {
  const res = await request(app).get('/api/produce/auction').set('Authorization', `Bearer ${token}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.lots as Array<Record<string, unknown>>;
}

async function auctionHistory(token: string) {
  const res = await request(app)
    .get('/api/produce/auction/history')
    .set('Authorization', `Bearer ${token}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.lots as Array<Record<string, unknown>>;
}

beforeAll(async () => {
  const farmerUser = await createAccount(Role.FARMER);
  const winnerUser = await createAccount(Role.VENDOR);
  const loserUser = await createAccount(Role.VENDOR);
  winnerName = winnerUser.name;

  const farmer = await prisma.farmer.create({ data: { userId: farmerUser.id }, select: { id: true } });
  farmerId = farmer.id;

  const winner = await prisma.vendor.create({
    data: { userId: winnerUser.id, shopName: 'Winning Shop', verificationStatus: 'VERIFIED' },
    select: { id: true },
  });
  winnerVendorId = winner.id;

  const loser = await prisma.vendor.create({
    data: { userId: loserUser.id, shopName: 'Other Shop', verificationStatus: 'VERIFIED' },
    select: { id: true },
  });
  loserVendorId = loser.id;

  farmerToken = await login(farmerUser.mobileNumber);
  winnerToken = await login(winnerUser.mobileNumber);
  loserToken = await login(loserUser.mobileNumber);
});

afterAll(async () => {
  await prisma.cropSale.deleteMany({ where: { lotId: { in: createdLotIds } } });
  await prisma.cropLot.deleteMany({ where: { id: { in: createdLotIds } } });
  await prisma.notification.deleteMany({ where: { userId: { in: createdUserIds } } });
  await prisma.vendor.deleteMany({ where: { id: { in: [winnerVendorId, loserVendorId] } } });
  await prisma.farmer.deleteMany({ where: { id: farmerId } });
  await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
});

describe('the auction grid', () => {
  it('keeps an open lot above a lot that sold an hour ago', async () => {
    const openId = await createLot({ title: 'খোলা লট', status: 'ACTIVE' });
    const soldId = await createLot({
      title: 'সদ্য বিক্রি',
      status: 'SOLD',
      soldAt: new Date(Date.now() - HOUR_MS),
    });

    const lots = await auctionFeed(loserToken);
    const openIndex = lots.findIndex((lot) => lot.id === openId);
    const soldIndex = lots.findIndex((lot) => lot.id === soldId);

    expect(openIndex).toBeGreaterThanOrEqual(0);
    expect(soldIndex).toBeGreaterThan(openIndex);
    expect(lots[soldIndex].status).toBe('SOLD');
    expect(lots[soldIndex].sold_price_per_maund).toBe(1400);
  });

  it('drops a lot from the grid once it has been sold for a day', async () => {
    const oldId = await createLot({
      title: 'কালকের বিক্রি',
      status: 'SOLD',
      soldAt: new Date(Date.now() - 25 * HOUR_MS),
    });

    const lots = await auctionFeed(loserToken);
    expect(lots.some((lot) => lot.id === oldId)).toBe(false);

    const history = await auctionHistory(loserToken);
    expect(history.some((lot) => lot.id === oldId)).toBe(true);
  });

  it('never offers a bid on a sold lot', async () => {
    // The card is rendered from `status`; this pins the field the client
    // switches on so a sold lot cannot be drawn as biddable.
    const soldId = await createLot({
      title: 'নিলাম শেষ',
      status: 'SOLD',
      soldAt: new Date(Date.now() - HOUR_MS),
    });
    const lots = await auctionFeed(winnerToken);
    const sold = lots.find((lot) => lot.id === soldId);
    expect(sold?.status).toBe('SOLD');
    expect(sold?.bid_closes_at).toBeNull();
  });

  it('keeps the winning shop private from other shops', async () => {
    const soldId = await createLot({
      title: 'গোপন ক্রেতা',
      status: 'SOLD',
      soldAt: new Date(Date.now() - HOUR_MS),
    });

    const asLoser = (await auctionFeed(loserToken)).find((lot) => lot.id === soldId);
    expect(asLoser?.buyer_name).toBeNull();
    expect(asLoser?.farmer_phone).toBeNull();

    // The seller and the buyer do see who they dealt with.
    const asWinner = (await auctionFeed(winnerToken)).find((lot) => lot.id === soldId);
    expect(asWinner?.buyer_name).toBe(winnerName);

    const asFarmer = (await auctionFeed(farmerToken)).find((lot) => lot.id === soldId);
    expect(asFarmer?.buyer_name).toBe(winnerName);
  });
});

describe('the auction archive', () => {
  it('holds expired and withdrawn lots that never reach the grid', async () => {
    const expiredId = await createLot({
      title: 'মেয়াদ শেষ',
      status: 'EXPIRED',
      expiresAt: new Date(Date.now() - 2 * HOUR_MS),
    });
    const withdrawnId = await createLot({ title: 'ফিরিয়ে নেওয়া', status: 'WITHDRAWN' });

    const feed = await auctionFeed(loserToken);
    expect(feed.some((lot) => lot.id === expiredId)).toBe(false);
    expect(feed.some((lot) => lot.id === withdrawnId)).toBe(false);

    const history = await auctionHistory(loserToken);
    expect(history.some((lot) => lot.id === expiredId)).toBe(true);
    expect(history.some((lot) => lot.id === withdrawnId)).toBe(true);
  });
});

describe('settlement announcements', () => {
  it('tells the farmer and the buyer when a lot sells', async () => {
    const lotId = await createLot({ title: 'ঘোষণার লট', status: 'ACTIVE' });
    // Due: a bid on it closed a minute ago.
    await prisma.cropLot.update({
      where: { id: lotId },
      data: {
        currentBidPerMaund: 1500,
        currentBidderId: winnerVendorId,
        bidClosesAt: new Date(Date.now() - 60_000),
      },
    });

    const result = await settleDueLots();
    expect(result.sold).toBeGreaterThanOrEqual(1);

    const settled = await prisma.cropLot.findUnique({
      where: { id: lotId },
      select: { status: true, soldPricePerMaund: true },
    });
    expect(settled?.status).toBe('SOLD');
    expect(settled?.soldPricePerMaund).toBe(1500);

    const farmerBell = await prisma.notification.findMany({
      where: { userId: createdUserIds[0], kind: 'auction' },
      select: { titleBn: true },
    });
    expect(farmerBell.some((n) => n.titleBn.includes('বিক্রি'))).toBe(true);

    const buyerBell = await prisma.notification.findMany({
      where: { userId: createdUserIds[1], kind: 'auction' },
      select: { titleBn: true },
    });
    expect(buyerBell.length).toBeGreaterThanOrEqual(1);
  });

  it('tells the farmer when a lot expires with no bid', async () => {
    await createLot({
      title: 'কেউ দাম দেয়নি',
      status: 'ACTIVE',
      expiresAt: new Date(Date.now() - 1_000),
    });

    await settleDueLots();

    const farmerBell = await prisma.notification.findMany({
      where: { userId: createdUserIds[0], kind: 'auction' },
      select: { titleBn: true },
    });
    expect(farmerBell.some((n) => n.titleBn.includes('সময় শেষ'))).toBe(true);
  });
});
