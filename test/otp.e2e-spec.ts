import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { OtpChannel } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  OTP_SENDER,
  OtpSendError,
  type OtpSendRequest,
} from '../src/modules/otp/otp-sender.interface.js';
import { FlutterwaveOtpClient } from '../src/modules/otp/flutterwave-otp.client.js';
import {
  bootE2EApp,
  SEED_USER_ID,
  SEED_USER_PHONE,
  SEED_USER_EMAIL,
  SEED_OTHER_PHONE,
  seedBaseFixtures,
  truncateAll,
  type BootedE2EApp,
} from './e2e-app.js';

const env = Object.fromEntries(
  [
    'REDIS_URL',
    'THROTTLE_STRICT_LIMIT',
    'THROTTLE_STRICT_TTL',
    'THROTTLE_STRICT_BLOCK_DURATION',
  ].map((k) => [k, process.env[k]]),
);
process.env.REDIS_URL = 'redis://localhost:6379/15';
process.env.THROTTLE_STRICT_LIMIT = '1000';
process.env.THROTTLE_STRICT_TTL = '60000';
process.env.THROTTLE_STRICT_BLOCK_DURATION = '60000';

describe('Flutterwave phone verification and email OTP (local integration)', () => {
  let ctx: BootedE2EApp;
  const sent: { reference: string; code: string; phone: string }[] = [];
  const emailSent: OtpSendRequest[] = [];
  let failSend = false,
    failVerify = false,
    verifyCalls = 0;
  let onVerify: (() => Promise<void>) | undefined;
  let createHook: (() => Promise<void>) | undefined;
  let sequence = 0;
  const provider = {
    async create(customer: { phone: string }) {
      const hook = createHook;
      createHook = undefined;
      if (hook) await hook();
      if (failSend) {
        failSend = false;
        throw new OtpSendError('provider unavailable');
      }
      const row = {
        reference: randomUUID(),
        code: String(++sequence).padStart(6, '0'),
        phone: customer.phone,
      };
      sent.push(row);
      return { reference: row.reference, expiresAt: new Date(Date.now() + 300000) };
    },
    async validate(reference: string, code: string) {
      verifyCalls++;
      if (onVerify) await onVerify();
      if (failVerify) throw new OtpSendError('provider unavailable');
      return sent.some((r) => r.reference === reference && r.code === code);
    },
  };
  const sender = {
    async send(request: OtpSendRequest) {
      emailSent.push(request);
    },
  };
  beforeEach(async () => {
    if (!ctx)
      ctx = await bootE2EApp({
        overrides: [
          { token: FlutterwaveOtpClient, useValue: provider },
          { token: OTP_SENDER, useValue: sender },
        ],
      });
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    sent.length = 0;
    emailSent.length = 0;
    failSend = false;
    failVerify = false;
    verifyCalls = 0;
    onVerify = undefined;
    createHook = undefined;
    await ctx.prisma.profile.update({
      where: { id: SEED_USER_ID },
      data: { phoneVerified: false },
    });
    ctx.setPrincipal();
  });
  afterAll(async () => {
    await ctx?.close();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const send = (target = SEED_USER_PHONE) =>
    ctx.http.post('/otp/send').send({ channel: 'PHONE', target });
  const verify = (code = sent.at(-1)!.code, target = SEED_USER_PHONE) =>
    ctx.http.post('/otp/verify').send({ channel: 'PHONE', target, code });
  const verified = async () =>
    (await ctx.prisma.profile.findUniqueOrThrow({ where: { id: SEED_USER_ID } })).phoneVerified;

  it('requires a session', async () => {
    await ctx.raw.post('/otp/send').send({ channel: 'PHONE', target: SEED_USER_PHONE }).expect(401);
  });
  it('sends a provider-issued challenge and never exposes or stores plaintext OTP', async () => {
    const r = await send().expect(201);
    expect(r.body).toEqual({ status: 'sent' });
    const row = await ctx.prisma.otpCode.findFirstOrThrow({
      where: { userId: SEED_USER_ID, used: false },
    });
    expect(row.code).toBeNull();
    expect(row.providerReference).toBe(sent[0]!.reference);
    expect(row.target).toBe(SEED_USER_PHONE);
    expect(emailSent).toHaveLength(0);
  });
  it('rejects an unowned phone before provider access', async () => {
    await send(SEED_OTHER_PHONE).expect(400);
    expect(sent).toHaveLength(0);
  });
  it('accepts equivalent Nigerian formatting and binds the canonical saved phone', async () => {
    await ctx.prisma.profile.update({
      where: { id: SEED_USER_ID },
      data: { phone: '+2349024563447' },
    });
    await send('09024563447').expect(201);
    await verify(sent[0]!.code, '2349024563447').expect(200);
    expect(await verified()).toBe(true);
  });
  it('verifies only through Flutterwave and consumes the challenge once', async () => {
    await send().expect(201);
    await verify().expect(200);
    await verify().expect(400);
    expect(await verified()).toBe(true);
    expect(verifyCalls).toBe(1);
  });
  it('bounds incorrect codes at five attempts and does not verify the profile', async () => {
    await send().expect(201);
    for (let i = 0; i < 6; i++) await verify('999999').expect(400);
    expect(verifyCalls).toBe(5);
    expect(await verified()).toBe(false);
  });
  it('rejects a four-digit phone code before provider validation', async () => {
    await send().expect(201);
    await verify('1234').expect(400);
    expect(verifyCalls).toBe(0);
  });
  it('rejects expired challenges without contacting the provider', async () => {
    await send().expect(201);
    await ctx.prisma.otpCode.updateMany({
      where: { userId: SEED_USER_ID },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    await verify().expect(400);
    expect(verifyCalls).toBe(0);
  });
  it('resending invalidates the earlier reference', async () => {
    await send().expect(201);
    const old = sent[0]!.code;
    await send().expect(201);
    await verify(old).expect(400);
    await verify().expect(200);
  });
  it('allows only one concurrent successful verification even if the provider accepts both', async () => {
    await send().expect(201);
    const results = await Promise.all([verify(), verify()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await verified()).toBe(true);
  });
  it('fails closed and invalidates a challenge after an unsuccessful send', async () => {
    failSend = true;
    await send().expect(503);
    expect(await ctx.prisma.otpCode.count({ where: { userId: SEED_USER_ID, used: false } })).toBe(
      0,
    );
  });
  it('does not mark verified when the validation provider is unavailable', async () => {
    await send().expect(201);
    failVerify = true;
    await verify().expect(503);
    expect(await verified()).toBe(false);
  });
  it('does not verify a changed saved phone after an in-flight provider response', async () => {
    await send().expect(201);
    onVerify = async () => {
      await ctx.prisma.profile.update({
        where: { id: SEED_USER_ID },
        data: { phone: '+2349000000003' },
      });
    };
    await verify().expect(400);
    expect(await verified()).toBe(false);
  });
  it('does not accept a challenge that expires during provider validation', async () => {
    await send().expect(201);
    onVerify = async () => {
      await ctx.prisma.otpCode.updateMany({
        where: { userId: SEED_USER_ID },
        data: { expiresAt: new Date(Date.now() - 1) },
      });
    };
    await verify().expect(400);
    expect(await verified()).toBe(false);
  });
  it('cannot activate an older send that completes after a newer resend', async () => {
    let unblock!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      entered = r;
    });
    createHook = () =>
      new Promise<void>((r) => {
        unblock = r;
        entered();
      });
    const old = send().then((r) => r);
    await enteredPromise;
    await send().expect(201);
    const current = sent.at(-1)!.code;
    unblock();
    expect((await old).status).toBe(409);
    await verify(current).expect(200);
  });
  it('does not consume a superseding challenge after an older validation finishes', async () => {
    await send().expect(201);
    const old = sent[0]!.code;
    let once = false;
    onVerify = async () => {
      if (!once) {
        once = true;
        await send().expect(201);
      }
    };
    await verify(old).expect(400);
    onVerify = undefined;
    await verify().expect(200);
  });
  it('retains four-digit hashed Resend email verification', async () => {
    await ctx.http
      .post('/otp/send')
      .send({ channel: OtpChannel.EMAIL, target: SEED_USER_EMAIL })
      .expect(201);
    expect(emailSent[0]!.code).toMatch(/^\d{4}$/);
    const row = await ctx.prisma.otpCode.findFirstOrThrow({
      where: { userId: SEED_USER_ID, channel: 'EMAIL' },
    });
    expect(row.code).toMatch(/^[0-9a-f]{64}$/);
    expect(row.providerReference).toBeNull();
    await ctx.http
      .post('/otp/verify')
      .send({ channel: 'EMAIL', target: SEED_USER_EMAIL, code: emailSent[0]!.code })
      .expect(200);
  });
  it('strictly rate-limits OTP sends before a second provider request', async () => {
    const cache = new Redis('redis://localhost:6379/14');
    await cache.flushdb();
    process.env.REDIS_URL = 'redis://localhost:6379/14';
    process.env.THROTTLE_STRICT_LIMIT = '1';
    let strict: BootedE2EApp | undefined;
    try {
      strict = await bootE2EApp({
        overrides: [
          { token: FlutterwaveOtpClient, useValue: provider },
          { token: OTP_SENDER, useValue: sender },
        ],
      });
      await strict.http
        .post('/otp/send')
        .send({ channel: 'PHONE', target: SEED_USER_PHONE })
        .expect(201);
      await strict.http
        .post('/otp/send')
        .send({ channel: 'PHONE', target: SEED_USER_PHONE })
        .expect(429);
      expect(sent).toHaveLength(1);
    } finally {
      await strict?.close();
      await cache.flushdb();
      await cache.quit();
      process.env.REDIS_URL = 'redis://localhost:6379/15';
      process.env.THROTTLE_STRICT_LIMIT = '1000';
    }
  });
});
