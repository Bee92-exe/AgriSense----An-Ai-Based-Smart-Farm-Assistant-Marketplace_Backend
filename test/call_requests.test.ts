import crypto from 'crypto';
import request from 'supertest';
import { Role, UserStatus } from '../src/generated/prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../src/app';
import prisma from '../src/config/db';
import { hashPassword } from '../src/lib/password';
import { normalizeMobile } from '../src/lib/phone';

/**
 * The callback queue behind the call buttons.
 *
 * The interesting parts are not "a row was written": they are who is allowed to
 * address whom, and that a second tap does not queue a second call. Both are
 * trust boundaries, so they are checked through the HTTP surface the app uses.
 */

const PASSWORD = 'C4llQueueTest!23';

const createdUserIds: string[] = [];

let farmerToken = '';
let farmerId = '';
let expertToken = '';
let expertUserId = '';
let vendorToken = '';
let bookingId = '';
let strangerId = '';

function nextMobile(): string {
  const digits = crypto.randomInt(0, 100_000_000).toString().padStart(8, '0');
  return `017${digits}`;
}

async function createAccount(role: Role): Promise<{ id: string; mobileNumber: string }> {
  const mobile = normalizeMobile(nextMobile());
  if (!mobile) throw new Error('Test mobile number is invalid');
  const user = await prisma.user.create({
    data: {
      name: `${role} Call Queue`,
      mobileNumber: mobile,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      location: 'Dhaka',
    },
    select: { id: true, mobileNumber: true },
  });
  createdUserIds.push(user.id);
  return user;
}

async function login(mobile: string): Promise<string> {
  const response = await request(app)
    .post('/api/auth/login')
    .send({ mobile, password: PASSWORD });
  expect(response.status).toBe(200);
  return response.body.access;
}

beforeAll(async () => {
  const farmer = await createAccount(Role.FARMER);
  farmerId = farmer.id;
  const expertUser = await createAccount(Role.EXPERT);
  expertUserId = expertUser.id;
  const vendorUser = await createAccount(Role.VENDOR);
  const stranger = await createAccount(Role.FARMER);
  strangerId = stranger.id;

  const expert = await prisma.expert.create({
    data: { userId: expertUser.id, specialization: 'Agronomy', verified: true },
    select: { id: true },
  });
  const plan = await prisma.consultationPlan.create({
    data: { expertId: expert.id, title: 'Call queue plan', period: 'monthly', price: 500 },
    select: { id: true },
  });
  const booking = await prisma.consultationBooking.create({
    data: {
      planId: plan.id,
      farmerId: farmer.id,
      topic: 'Blast on winter paddy',
      mode: 'call',
      at: new Date(),
      minutes: 20,
    },
    select: { id: true },
  });
  bookingId = booking.id;

  await prisma.vendor.create({
    data: {
      userId: vendorUser.id,
      shopName: `Call Shop ${crypto.randomBytes(2).toString('hex')}`,
      verificationStatus: 'ACTIVE',
    },
  });

  farmerToken = await login(farmer.mobileNumber);
  expertToken = await login(expertUser.mobileNumber);
  vendorToken = await login(vendorUser.mobileNumber);
}, 60_000);

afterAll(async () => {
  await prisma.callRequest.deleteMany({
    where: {
      OR: [{ requesterId: { in: createdUserIds } }, { targetId: { in: createdUserIds } }],
    },
  });
  await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  await prisma.$disconnect();
});

describe('callback requests', () => {
  it('records an expert booking call once, however many times it is tapped', async () => {
    const first = await request(app)
      .post(`/api/expert/bookings/${bookingId}/call`)
      .set('Authorization', `Bearer ${expertToken}`)
      .send({ channel: 'call' });
    expect(first.status).toBe(201);
    expect(first.body.request.status).toBe('requested');

    const second = await request(app)
      .post(`/api/expert/bookings/${bookingId}/call`)
      .set('Authorization', `Bearer ${expertToken}`)
      .send({ channel: 'call' });
    expect(second.status).toBe(201);
    expect(second.body.request.id).toBe(first.body.request.id);

    const inbox = await request(app)
      .get('/api/calls/mine')
      .set('Authorization', `Bearer ${farmerToken}`);
    expect(inbox.status).toBe(200);
    const mine = inbox.body.incoming.filter(
      (row: { context_id: string | null }) => row.context_id === bookingId,
    );
    expect(mine).toHaveLength(1);
    expect(mine[0].requester.role).toBe('expert');
  });

  it('refuses a booking that belongs to another expert', async () => {
    const response = await request(app)
      .post(`/api/expert/bookings/${bookingId}/call`)
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({});
    expect(response.status).toBe(403);
  });

  it('tells the target through their notification bell', async () => {
    const inbox = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${farmerToken}`);
    expect(inbox.status).toBe(200);
    expect(inbox.body.unread).toBeGreaterThanOrEqual(1);

    const call = inbox.body.notifications.find(
      (row: { kind: string }) => row.kind === 'call_request',
    );
    expect(call.title_bn).toContain('কল');

    const cleared = await request(app)
      .post('/api/notifications/read-all')
      .set('Authorization', `Bearer ${farmerToken}`);
    expect(cleared.status).toBe(200);

    const after = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${farmerToken}`);
    expect(after.body.unread).toBe(0);
  });

  it('refuses a vendor call to an account that never bought from the shop', async () => {
    const response = await request(app)
      .post(`/api/vendor/customers/${strangerId}/call`)
      .set('Authorization', `Bearer ${vendorToken}`)
      .send({ channel: 'call' });
    expect(response.status).toBe(404);
  });

  it('closes a request for either party, and hides it from everyone else', async () => {
    const inbox = await request(app)
      .get('/api/calls/mine')
      .set('Authorization', `Bearer ${farmerToken}`);
    const requestId = inbox.body.incoming[0].id as string;

    // A stranger is told the request does not exist, not that it is forbidden:
    // confirming it exists would leak who is talking to whom.
    const stranger = await request(app)
      .post(`/api/calls/${requestId}/done`)
      .set('Authorization', `Bearer ${vendorToken}`);
    expect(stranger.status).toBe(404);

    const done = await request(app)
      .post(`/api/calls/${requestId}/done`)
      .set('Authorization', `Bearer ${farmerToken}`);
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('done');

    const after = await request(app)
      .get('/api/calls/mine')
      .set('Authorization', `Bearer ${farmerToken}`);
    expect(after.body.incoming).toHaveLength(0);
  });

  it('refuses a bare call request against an account with no shared history', async () => {
    const response = await request(app)
      .post('/api/calls')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ target_user_id: strangerId, context: 'customer' });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('call_not_allowed');
  });

  it('requires a context instead of guessing one', async () => {
    const response = await request(app)
      .post('/api/calls')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ target_user_id: strangerId });
    expect(response.status).toBe(400);
  });

  it('accepts a generic request between two accounts that share a booking', async () => {
    const response = await request(app)
      .post('/api/calls')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ target_user_id: expertUserId, context: 'booking', context_id: bookingId });
    expect(response.status).toBe(201);
    expect(response.body.request.target.role).toBe('expert');
  });
});
