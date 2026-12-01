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
let spareId = '';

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

  const spare = await prisma.product.create({
    data: {
      name: 'Plentiful seed pack',
      category: 'Seeds',
      price: 90,
      stockLevel: 5,
      vendorId: vendor.vendorId!,
    },
    select: { id: true },
  });

  scarceId = scarce.id;
  emptyId = empty.id;
  spareId = spare.id;
  createdProductIds.push(scarce.id, empty.id, spare.id);

  farmerToken = await login(farmer.mobileNumber);
}, 30_000);

// Every case starts from the same stock, so the order of the tests cannot matter.
afterEach(async () => {
  await prisma.order.deleteMany({ where: { userId: farmerId } });
  await prisma.product.update({ where: { id: scarceId }, data: { stockLevel: 1 } });
  await prisma.product.update({ where: { id: emptyId }, data: { stockLevel: 0 } });
  await prisma.product.update({ where: { id: spareId }, data: { stockLevel: 5 } });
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
  it('rejects the line when the row changes under it', async () => {
    // The guard can only be reached by a real race: a duplicate cart line is
    // rejected with 400 and the preflight catches everything else. So the race
    // is staged — a transaction holds the row and drops stock to 0 without
    // committing, the checkout passes the preflight against the old value, then
    // blocks on the row lock. When the blocker commits, the guarded update
    // re-evaluates its WHERE and matches nothing.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired!: () => void;
    const locked = new Promise<void>((resolve) => {
      acquired = resolve;
    });

    const blocker = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`UPDATE "Product" SET "stockLevel" = 0 WHERE "id" = ${scarceId}::uuid`;
        acquired();
        await held;
      },
      { timeout: 15_000, maxWait: 5_000 },
    );

    await locked;

    // `.then()` starts the request now. A supertest `Test` is lazy — without
    // this it does not dispatch until it is awaited, which happens after the
    // blocker has already committed and the race is over.
    const pending = request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({
        items: cart([
          // Reserved first, and must come back when the next line loses.
          { id: spareId, quantity: 1 },
          { id: scarceId, quantity: 1 },
        ]),
      })
      .then((response) => response);

    // Long enough for the preflight to read the old value and the update to
    // block on the lock; the blocker then commits and releases it.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    release();
    await blocker;

    const response = await pending;

    expect(response.status).toBe(409);
    // The guard's message, not the preflight's ("Not enough stock for ..."):
    // this proves the write itself refused, rather than an earlier check.
    expect(response.body.message).toContain('Stock changed while placing the order');
    expect(await prisma.order.count({ where: { userId: farmerId } })).toBe(0);
    // The spare line was reserved before the contended one lost. A rejected
    // cart must not consume it.
    expect(await stockOf(spareId)).toBe(5);
  }, 30_000);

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
