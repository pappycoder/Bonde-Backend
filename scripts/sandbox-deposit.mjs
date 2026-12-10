import 'reflect-metadata';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { assertSandbox } from './sandbox-onboard.mjs';

const args = process.argv.slice(2);
const option = (key) => {
  const i = args.indexOf(`--${key}`);
  return i < 0 ? undefined : args[i + 1];
};
const target = option('environment'),
  email = option('email'),
  amount = option('amount'),
  record = option('record');
if (
  !['production', 'preview'].includes(target) ||
  !email ||
  !/^\d+(\.\d{1,2})?$/.test(amount || '') ||
  Number(amount) <= 0 ||
  !record
)
  throw new Error('Specify --environment, --email, positive --amount and private --record path');
const manifest = JSON.parse(readFileSync(option('file') || '.env.vercel.json', 'utf8'));
Object.assign(process.env, manifest.shared, manifest[target]);
const { default: configuration } = await import('../dist/config/configuration.js');
const { FlutterwaveClient } = await import('../dist/modules/finance/flutterwave.client.js');
const settings = configuration();
const db = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  log: [],
});
try {
  await assertSandbox(settings, db);
  const profile = await db.profile.findUniqueOrThrow({
    where: { email },
    select: { id: true, email: true, phone: true },
  });
  const customer = await db.financeCustomer.findUniqueOrThrow({ where: { userId: profile.id } });
  if (!customer.identityRef?.startsWith('sandbox-fixture-v1:') || customer.bankStatus !== 'READY')
    throw new Error('Explicit sandbox fixture banking must be ready');
  const savedRecord = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : null;
  const txRef = savedRecord?.reference ?? `bonde-wallet-${profile.id}-${randomUUID()}`;
  if (!txRef.startsWith(`bonde-wallet-${profile.id}-`))
    throw new Error('Unique wallet top-up reference required');
  const client = new FlutterwaveClient(new ConfigService(settings));
  let checkoutCreated = false;
  if (existsSync(record)) {
    const saved = JSON.parse(readFileSync(record, 'utf8'));
    if (saved.userId !== profile.id || saved.amount !== amount || saved.reference !== txRef)
      throw new Error('Deposit attempt record mismatch');
  } else {
    writeFileSync(
      record,
      JSON.stringify({
        userId: profile.id,
        amount,
        reference: txRef,
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600, flag: 'wx' },
    );
    checkoutCreated = true;
    const checkout = await client.call('/payments', 'POST', {
      tx_ref: txRef,
      amount,
      currency: 'NGN',
      customer: { email },
      payment_options: 'banktransfer',
      redirect_url: `${settings.publicUrl.replace(/\/$/, '')}/api/billing/checkout/return`,
    });
    const url = new URL(checkout.link);
    if (
      url.protocol !== 'https:' ||
      !['checkout.flutterwave.com', 'checkout-v2.dev-flutterwave.com'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.port
    )
      throw new Error('Invalid sandbox checkout destination');
    writeFileSync(
      record,
      JSON.stringify({
        userId: profile.id,
        amount,
        reference: txRef,
        checkoutUrl: url.href,
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    console.log(
      JSON.stringify({
        status: 'CHECKOUT_READY',
        instruction:
          'Open checkoutUrl from the private record, complete the mocked payment, then rerun with this record. No new charge will be created.',
      }),
    );
  }
  let verified;
  for (let attempt = 0; attempt < (checkoutCreated ? 0 : 3); attempt++) {
    try {
      const data = await client.call(
        `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`,
      );
      if (data.status === 'successful') {
        verified = data;
        break;
      }
    } catch (error) {
      if (![400, 404].includes(error.status)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!verified) {
    console.log(
      JSON.stringify({
        status: 'PENDING',
        retry: 'Rerun with the same record to verify; no new charge will be created',
      }),
    );
  } else {
    if (
      !Number.isSafeInteger(verified.id) ||
      verified.id <= 0 ||
      verified.tx_ref !== txRef ||
      verified.currency !== 'NGN' ||
      verified.payment_type !== 'bank_transfer' ||
      Number(verified.amount) !== Number(amount) ||
      (verified.customer?.email !== email &&
        !/^ravesb_[a-f0-9]+_[^@\s]+@[^@\s]+$/.test(verified.customer?.email || ''))
    )
      throw new Error('Verified provider payment does not match the deposit attempt');
    const body = JSON.stringify({
      event: 'charge.completed',
      data: { id: verified.id, tx_ref: txRef },
    });
    // Replay an independently verified sandbox notification through the actual production-deployed handler.
    const url = new URL(settings.publicUrl);
    if (url.protocol !== 'https:' || url.username || url.password)
      throw new Error('HTTPS backend required');
    const response = await fetch(`${url.origin}/api/finance/webhooks/flutterwave`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'flutterwave-signature': createHmac(
          'sha256',
          settings.finance.flutterwaveWebhookSigningSecret,
        )
          .update(body)
          .digest('base64'),
      },
      body,
      signal: AbortSignal.timeout(30000),
    });
    writeFileSync(
      record,
      JSON.stringify({
        userId: profile.id,
        amount,
        reference: txRef,
        transactionId: verified.id,
        verifiedAt: new Date().toISOString(),
        webhookHttp: response.status,
      }),
      { mode: 0o600 },
    );
    console.log(
      JSON.stringify({
        environment: 'sandbox',
        providerStatus: verified.status,
        amount,
        transactionId: verified.id,
        webhookHttp: response.status,
        creditedManually: false,
      }),
    );
    if (!response.ok) process.exitCode = 1;
  }
} catch (error) {
  console.error(
    `Sandbox deposit stopped (${error.status || error.name}); reconcile the same record before retrying. No credentials logged.`,
  );
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
