import crypto from 'crypto';
import request from 'supertest';
import { Role, UserStatus } from '../src/generated/prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import app from '../src/app';
import prisma from '../src/config/db';
import { hashPassword } from '../src/lib/password';
import { normalizeMobile } from '../src/lib/phone';

/**
 * The dashboard totals and the admin's view of the auction.
 *
 * The per-day series is the part worth pinning: the columns are `timestamp
 * without time zone` holding UTC wall time, so a sale at 20:00Z on 1 December
 * is 02:00 on the 2nd in Dhaka and must be counted on the 2nd. Bucketing on the
 * raw column would put it a day early, every day, for every evening sale.
 */

const PASSWORD = 'Summ4ryTest!23';

const createdUserIds: string[] = [];
const createdLotIds: string[] = [];

let farmerToken = '';
let vendorToken = '';
let adminToken = '';
let farmerId = '';
let vendorId = '';

function nextMobile(prefix: string): string {
  const digits = crypto.randomInt(0, 100_000_000).toString().padStart(8, '0');
  return normalizeMobile(`${prefix}${digits}`) as string;
}

async function createAccount(role: Role) {
  const user = await prisma.user.create({
    data: {
      name: `${role} Summary Test`,
      mobileNumber: nextMobile('017'),
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      location: 'ঢাকা',
    },
    select: { id: true, mobileNumber: true },
  });
  createdUserIds.push(user.id);
  return user;
}

async function login(mobileNumber: string): Promise<string> {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ mobile: mobileNumber, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.access as string;
}

async function soldLot(title: string, total: number, kg: number, at: Date) {
  const lot = await prisma.cropLot.create({
    data: {
      farmerId,
      crop: 'rice',
      title,
      quantityKg: kg,
      askingPricePerMaund: 1200,
      district: 'ঢাকা',
      status: 'SOLD',
      expiresAt: new Date(at.getTime() + 60 * 60 * 1000),
      soldAt: at,
      soldPricePerMaund: 1300,
      buyerVendorId: vendorId,
    },
    select: { id: true },
  });
  createdLotIds.push(lot.id);
  await prisma.cropSale.create({
    data: {
      lotId: lot.id,
      farmerId,
      vendorId,
      quantityKg: kg,
      ratePerMaund: 1300,
      total,
      createdAt: at,
    },
  });
  return lot.id;
}

beforeAll(async () => {
  const farmerUser = await createAccount(Role.FARMER);
  const vendorUser = await createAccount(Role.VENDOR);
  const adminUser = await createAccount(Role.ADMIN);

  const farmer = await prisma.farmer.create({
    data: { userId: farmerUser.id },
    select: { id: true },
  });
  farmerId = farmer.id;

  const vendor = await prisma.vendor.create({
    data: { userId: vendorUser.id, shopName: 'Summary Shop', verificationStatus: 'VERIFIED' },
    select: { id: true },
  });
  vendorId = vendor.id;

  farmerToken = await login(farmerUser.mobileNumber);
  vendorToken = await login(vendorUser.mobileNumber);
  adminToken = await login(adminUser.mobileNumber);

  // 20:00Z on 1 Dec is 02:00 on the 2nd in Dhaka; 17:00Z is 23:00 on the 1st.
  await soldLot('সন্ধ্যার ধান', 4000, 80, new Date('2026-12-01T17:00:00Z'));
  await soldLot('রাতের ধান', 6000, 120, new Date('2026-12-01T20:00:00Z'));

  // One live lot with no bid, so the admin queue has something to show.
  const live = await prisma.cropLot.create({
    data: {
      farmerId,
      crop: 'potato',
      title: 'অপেক্ষমাণ আলু',
      quantityKg: 40,
      askingPricePerMaund: 900,
      district: 'বগুড়া',
      status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
    },
    select: { id: true },
  });
  createdLotIds.push(live.id);
});

afterAll(async () => {
  await prisma.cropSale.deleteMany({ where: { lotId: { in: createdLotIds } } });
  await prisma.cropLot.deleteMany({ where: { id: { in: createdLotIds } } });
  await prisma.vendor.deleteMany({ where: { id: vendorId } });
  await prisma.farmer.deleteMany({ where: { id: farmerId } });
  await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
});

describe('GET /api/produce/summary', () => {
  it('totals what the farmer earned and when', async () => {
    const res = await request(app)
      .get('/api/produce/summary')
      .set('Authorization', `Bearer ${farmerToken}`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const summary = res.body.summary;

    expect(summary.total).toBe(10_000);
    // 80 kg + 120 kg = 5 maunds.
    expect(summary.quantity_maund).toBe(5);
    expect(summary.sales_count).toBe(2);
    expect(summary.live_lots).toBe(1);

    const days = Object.fromEntries(
      (summary.by_day as Array<{ day: string; total: number; count: number }>).map((d) => [
        d.day,
        d.total,
      ]),
    );
    // Dhaka days, not UTC days: the evening sale belongs to the 2nd.
    expect(days['2026-12-01']).toBe(4000);
    expect(days['2026-12-02']).toBe(6000);
  });

  it('reports a shop its own auction spend, not the farmer\'s earnings', async () => {
    const res = await request(app)
      .get('/api/produce/summary')
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.summary.total).toBe(10_000);
    expect(res.body.summary.sales_count).toBe(2);
    // A vendor has no lots on the block, so nothing is "live" for them.
    expect(res.body.summary.live_lots).toBe(0);
  });

  it('refuses an unauthenticated caller', async () => {
    const res = await request(app).get('/api/produce/summary');
    expect(res.status).toBe(401);
  });
});

describe('GET /api/admin/auction', () => {
  it('counts the market and lists what is waiting for a bid', async () => {
    const res = await request(app)
      .get('/api/admin/auction')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.auction.live_lots).toBeGreaterThanOrEqual(1);
    expect(res.body.auction.total_sales).toBeGreaterThanOrEqual(2);
    expect(res.body.auction.total_value).toBeGreaterThanOrEqual(10_000);

    const recent = res.body.recent_sales as Array<Record<string, unknown>>;
    expect(recent.some((sale) => sale.title === 'রাতের ধান')).toBe(true);
    // Money is integer taka on the wire, and quantity is maunds.
    expect(recent.every((sale) => Number.isInteger(sale.total))).toBe(true);

    const waiting = res.body.awaiting_bids as Array<Record<string, unknown>>;
    expect(waiting.some((lot) => lot.title === 'অপেক্ষমাণ আলু')).toBe(true);
  });

  it('is closed to a vendor', async () => {
    const res = await request(app)
      .get('/api/admin/auction')
      .set('Authorization', `Bearer ${vendorToken}`);
    expect(res.status).toBe(403);
  });
});
