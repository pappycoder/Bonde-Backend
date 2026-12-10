import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSandbox, onboardSandbox } from './sandbox-onboard.mjs';
const settings = {
  finance: {
    environment: 'sandbox',
    flutterwaveSecretKey: 'FLWSECK_TEST-fixture',
    sudoBaseUrl: 'https://api.sandbox.sudo.cards',
    sudoKey: 'fixture',
  },
};
const db = (environment) => ({
  financeInstallation: { findUnique: async () => ({ environment }) },
});
test('fixture provisioning rejects live keys, live Sudo and live ledger before provider calls', async () => {
  for (const finance of [
    { ...settings.finance, environment: 'production' },
    { ...settings.finance, flutterwaveSecretKey: 'FLWSECK-live' },
    { ...settings.finance, sudoBaseUrl: 'https://api.sudo.cards' },
  ])
    await assert.rejects(assertSandbox({ finance }, db('sandbox')));
  await assert.rejects(assertSandbox(settings, db('production')));
  await assertSandbox(settings, db('sandbox'));
});
test('verified identities cannot be replaced by sandbox fixtures', async () => {
  await assert.rejects(
    onboardSandbox({
      settings,
      db: {
        ...db('sandbox'),
        profile: {
          findUniqueOrThrow: async () => ({
            id: 'owner',
            emailVerified: true,
            phone: '+2348000000001',
          }),
        },
        kycVerification: { findUnique: async () => ({ status: 'VERIFIED' }) },
      },
      email: 'test@example.test',
    }),
    /Refusing to replace/,
  );
});
test('an adopted DVA record must match both owner and wallet reference', async () => {
  await assert.rejects(
    onboardSandbox({
      settings,
      db: {
        ...db('sandbox'),
        profile: {
          findUniqueOrThrow: async () => ({
            id: 'owner',
            emailVerified: true,
            phone: '+2348000000001',
          }),
        },
        kycVerification: { findUnique: async () => null },
      },
      email: 'test@example.test',
      adoptedDva: {
        userId: 'other',
        reference: 'bonde-wallet-other',
        http: 200,
        response: { status: 'success' },
      },
    }),
    /does not belong/,
  );
});
test('uncertain bank setup cannot trigger a second creation POST', async () => {
  let posts = 0;
  const tx = {
    $queryRaw: async () => [],
    financeCustomer: { upsert: async () => ({ bankStatus: 'PROCESSING' }) },
  };
  await assert.rejects(
    onboardSandbox({
      settings,
      db: {
        ...db('sandbox'),
        profile: {
          findUniqueOrThrow: async () => ({
            id: 'owner',
            emailVerified: true,
            phone: '+2348000000001',
          }),
        },
        kycVerification: { findUnique: async () => null },
        $transaction: (action) => action(tx),
      },
      flutterwave: {
        call: async () => {
          posts++;
        },
      },
      email: 'test@example.test',
    }),
    /requires reconciliation/,
  );
  assert.equal(posts, 0);
});
test('completed sandbox setup is idempotent without provider calls or KYC writes', async () => {
  const tx = {
    $queryRaw: async () => [],
    financeCustomer: {
      upsert: async () => ({
        bankStatus: 'READY',
        identityRef: 'sandbox-fixture-v1:attempt',
        sudoId: 'holder',
      }),
    },
  };
  const result = await onboardSandbox({
    settings,
    db: {
      ...db('sandbox'),
      profile: {
        findUniqueOrThrow: async () => ({
          id: 'owner',
          emailVerified: true,
          phone: '+2348000000001',
        }),
      },
      kycVerification: { findUnique: async () => null },
      $transaction: (action) => action(tx),
    },
    email: 'test@example.test',
  });
  assert.equal(result.identityMode, 'TEST_FIXTURE');
  assert.equal(result.productionKycChanged, false);
});
