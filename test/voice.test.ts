import crypto from 'crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import app from '../src/app';
import prisma from '../src/config/db';

const createdUserIds: string[] = [];

function nextMobile(): string {
  const digits = crypto.randomInt(0, 100_000_000).toString().padStart(8, '0');
  return `019${digits}`;
}

async function registerFarmer() {
  const response = await request(app)
    .post('/api/auth/register')
    .send({
      name: 'Voice Test Farmer',
      mobile: nextMobile(),
      password: 'Str0ngPass!23',
      role: 'farmer',
      district: 'Dhaka',
    });

  if (response.status === 201) createdUserIds.push(response.body.user.id);
  return { access: response.body.access as string, userId: response.body.user?.id as string };
}

function auth(access: string) {
  return { Authorization: `Bearer ${access}` };
}

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  await prisma.$disconnect();
});

describe('voice gender preference', () => {
  it('defaults to female, so deploying does not change anyone’s voice', async () => {
    const { access } = await registerFarmer();

    const me = await request(app).get('/api/users/me').set(auth(access));

    expect(me.status).toBe(200);
    expect(me.body.user.voice_gender).toBe('female');
  });

  it('saves a change and returns it on the next profile read', async () => {
    const { access } = await registerFarmer();

    const update = await request(app).put('/api/users/me').set(auth(access)).send({ voiceGender: 'MALE' });
    expect(update.status).toBe(200);
    expect(update.body.user.voice_gender).toBe('male');

    // Read it back from a separate request: the update response could echo the
    // request body, so only a second read proves it reached the database.
    const me = await request(app).get('/api/users/me').set(auth(access));
    expect(me.body.user.voice_gender).toBe('male');
  });

  it('leaves the voice alone when a profile edit omits it', async () => {
    const { access } = await registerFarmer();
    await request(app).put('/api/users/me').set(auth(access)).send({ voiceGender: 'MALE' });

    const update = await request(app).put('/api/users/me').set(auth(access)).send({ name: 'Renamed Farmer' });

    expect(update.status).toBe(200);
    expect(update.body.user.name).toBe('Renamed Farmer');
    // The common edit — renaming yourself — must not reset the voice to default.
    expect(update.body.user.voice_gender).toBe('male');
  });

  it('rejects a value that is not a voice instead of failing at the database', async () => {
    const { access } = await registerFarmer();

    const update = await request(app).put('/api/users/me').set(auth(access)).send({ voiceGender: 'ROBOT' });

    expect(update.status).toBe(400);
    expect(update.body.code).toBe('validation_error');
  });

  it('rejects a non-string voice rather than coercing it', async () => {
    const { access } = await registerFarmer();

    // String(['MALE']) is 'MALE', so coercing would accept this as a real
    // choice. The value has to be a string to be a setting.
    const update = await request(app)
      .put('/api/users/me')
      .set(auth(access))
      .send({ voiceGender: ['MALE'] });

    expect(update.status).toBe(400);
    expect(update.body.code).toBe('validation_error');
  });

  it('rejects an unknown voice on the speech endpoint before synthesising', async () => {
    const { access, userId } = await registerFarmer();
    // A new registration is pending, and /api/ai refuses a pending account
    // before it ever reaches the handler. Approve it so the request gets as far
    // as the validation this test is about.
    await prisma.user.update({ where: { id: userId }, data: { status: 'ACTIVE' } });

    const speech = await request(app)
      .post('/api/ai/tts')
      .set(auth(access))
      .send({ text: 'আপনার ধানে ব্লাস্ট রোগ হয়েছে।', voice: 'ROBOT' });

    // A 503 would mean it tried to synthesise and found no engine; 400 means the
    // request never reached the sidecar, which is the point of validating first.
    expect(speech.status).toBe(400);
    expect(speech.body.code).toBe('validation_error');
  });
});
