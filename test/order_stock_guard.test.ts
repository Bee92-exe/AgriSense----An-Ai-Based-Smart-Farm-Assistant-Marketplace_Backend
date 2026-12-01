import crypto from 'crypto';
import request from 'supertest';
import { Role, UserStatus } from '../src/generated/prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import app from '../src/app';
import prisma from '../src/config/db';
import { hashPassword } from '../src/lib/password';
import { normalizeMobile } from '../src/lib/phone';

/**
 * The stock reservation in `createOrder`.
 *
 * The guard is a conditional `updateMany`, so the interesting failure is not a
 * single oversell — that is caught by the preflight check and needs no database
 * — but what happens to the *other* lines of the cart when one of them loses.
 * A cart is one transaction, so a 409 on the second item must leave the first
 * item's reservation rolled back; otherwise a farmer whose cart was rejected
 * still loses stock that nobody ordered.
 *
 * `test/staff.test.ts` inserts orders directly, which never reaches this path.
 */

const PASSWORD = 'St0ckGuardTest!23';

const createdUserIds: string[] = [];
const createdVendorIds: string[] = [];
const createdProductIds: string[] = [];

let farmerToken = '';
let farmerId = '';
let scarceId = '';
let emptyId = '';

function nextMobile(): string {
  const digits = crypto.randomInt(0, 100_000_000).toString().padStart(8, '0');
  return `017${digits}`;
}

async function createAccount(
  role: Role,
): Promise<{ id: string; mobileNumber: string; vendorId?: string }> {
  const mobile = normalizeMobile(nextMobile());
  if (!mobile) throw new Error('Test mobile number is invalid');
  const user = await prisma.user.create({
    data: {
      name: `${role} Stock Guard`,
      mobileNumber: mobile,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      location: 'Dhaka',
    },
    select: { id: true, mobileNumber: true },
  });
  createdUserIds.push(user.id);

  if (role === Role.FARMER) {
    await prisma.farmer.create({ data: { userId: user.id } });
  } else if (role === Role.VENDOR) {
    const vendor = await prisma.vendor.create({
      data: {
        userId: user.id,
        shopName: `Stock Shop ${crypto.randomBytes(2).toString('hex')}`,
        verificationStatus: 'ACTIVE',
      },
      select: { id: true },
    });
    createdVendorIds.push(vendor.id);
    return { ...user, vendorId: vendor.id };
  }

  return user;
}

async function login(mobile: string): Promise<string> {
  const response = await request(app)
    .post('/api/auth/login')
    .send({ mobile, password: PASSWORD });
  expect(response.status).toBe(200);
  return response.body.access;
}

async function stockOf(productId: string): Promise<number> {
  const row = await prisma.product.findUnique({
    where: { id: productId },
    select: { stockLevel: true },
  });
  return row?.stockLevel ?? -1;
}

beforeAll(async () => {
  const vendor = await createAccount(Role.VENDOR);
  const farmer = await createAccount(Role.FARMER);
  farmerId = farmer.id;

  const scarce = await prisma.product.create({
    data: {
      name: 'Scarce seed pack',
      category: 'Seeds',
      price: 120,
      stockLevel: 1,
      vendorId: vendor.vendorId!,
    },
    select: { id: true },
  });
  const empty = await prisma.product.create({
    data: {
      name: 'Sold out fertiliser',
      category: 'Fertiliser',
      price: 900,
      stockLevel: 0,
      vendorId: vendor.vendorId!,
    },
    select: { id: true },
  });

  scarceId = scarce.id;
  emptyId = empty.id;
  createdProductIds.push(scarce.id, empty.id);

  farmerToken = await login(farmer.mobileNumber);
}, 30_000);

// Every case starts from the same stock, so the order of the tests cannot matter.
afterEach(async () => {
  await prisma.order.deleteMany({ where: { userId: farmerId } });
  await prisma.product.update({ where: { id: scarceId }, data: { stockLevel: 1 } });
  await prisma.product.update({ where: { id: emptyId }, data: { stockLevel: 0 } });
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await prisma.order.deleteMany({ where: { userId: { in: createdUserIds } } });
  }
  if (createdProductIds.length > 0) {
    await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } });
  }
  if (createdVendorIds.length > 0) {
    await prisma.vendor.deleteMany({ where: { id: { in: createdVendorIds } } });
  }
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  await prisma.$disconnect();
});

const cart = (items: Array<{ id: string; quantity: number }>) =>
  items.map((item) => ({ product_id: item.id, quantity: item.quantity }));

describe('checkout stock reservation', () => {
  it('rolls back the earlier reservation when a later one loses the guard', async () => {
    // The same product twice. `parseItems` does not merge duplicate lines and
    // the preflight reads one cached row, so both lines pass the preflight with
    // stock 1 — the second `updateMany` is what fails. That is the guard, and
    // reaching it this way needs no timing.
    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({
        items: cart([
          { id: scarceId, quantity: 1 },
          { id: scarceId, quantity: 1 },
        ]),
      });

    expect(response.status).toBe(409);
    // The first line was reserved before the second failed. Without the
    // transaction the farmer loses a unit for an order that never existed.
    expect(await stockOf(scarceId)).toBe(1);
    expect(await prisma.order.count({ where: { userId: farmerId } })).toBe(0);
  });

  it('refuses a sold-out line before writing anything', async () => {
    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({
        items: cart([
          { id: scarceId, quantity: 1 },
          { id: emptyId, quantity: 1 },
        ]),
      });

    expect(response.status).toBe(409);
    expect(await stockOf(scarceId)).toBe(1);
    expect(await stockOf(emptyId)).toBe(0);
  });

  it('places the order and decrements when the stock is there', async () => {
    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ items: cart([{ id: scarceId, quantity: 1 }]) });

    expect(response.status).toBe(201);
    expect(await stockOf(scarceId)).toBe(0);
    expect(await prisma.order.count({ where: { userId: farmerId } })).toBe(1);
  });
});
