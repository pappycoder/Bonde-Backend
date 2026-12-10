import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const fixturePrefix = 'sandbox-fixture-v1:';

export async function assertSandbox(settings, db) {
  const f = settings.finance;
  if (
    f.environment !== 'sandbox' ||
    !f.flutterwaveSecretKey?.startsWith('FLWSECK_TEST-') ||
    f.sudoBaseUrl !== 'https://api.sandbox.sudo.cards' ||
    !f.sudoKey
  )
    throw new Error('Sandbox ledger and both sandbox provider configurations are required');
  const installation = await db.financeInstallation.findUnique({ where: { id: 'installation' } });
  if (installation?.environment !== 'sandbox') throw new Error('Refusing a non-sandbox database');
}

/** Operator-only fixture provisioning. No HTTP endpoint and no production KYC mutation. */
export async function onboardSandbox({ settings, db, flutterwave, sudo, email, adoptedDva }) {
  await assertSandbox(settings, db);
  const profile = await db.profile.findUniqueOrThrow({
    where: { email },
    select: { id: true, email: true, emailVerified: true, phone: true },
  });
  if (!profile.emailVerified || !profile.phone)
    throw new Error('Verified email and contact phone required');
  const kyc = await db.kycVerification.findUnique({ where: { userId: profile.id } });
  if (kyc?.status === 'VERIFIED')
    throw new Error('Refusing to replace a verified identity with a test fixture');
  const reference = `bonde-wallet-${profile.id}`;
  if (
    adoptedDva &&
    (adoptedDva.userId !== profile.id ||
      adoptedDva.reference !== reference ||
      adoptedDva.http !== 200 ||
      adoptedDva.response?.status !== 'success')
  )
    throw new Error('DVA attempt record does not belong to this sandbox test account');
  const audit = (tx, action, metadata = {}) =>
    tx.auditLog.create({
      data: {
        id: randomUUID(),
        userId: profile.id,
        action,
        entityType: 'finance_customer',
        entityId: profile.id,
        metadata: { environment: 'sandbox', identityMode: 'TEST_FIXTURE', ...metadata },
      },
    });
  let customer = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM profiles WHERE id=${profile.id}::uuid FOR UPDATE`;
    const current = await tx.financeCustomer.upsert({
      where: { userId: profile.id },
      create: { userId: profile.id },
      update: {},
    });
    if (current.bankStatus === 'READY' && current.identityRef?.startsWith(fixturePrefix))
      return current;
    if (
      current.bankStatus !== 'PENDING' ||
      current.bankAccountId ||
      current.flutterwaveCustomerCode ||
      current.sudoId
    )
      throw new Error(
        'Existing or uncertain provisioning requires reconciliation; no POST repeated',
      );
    const claimed = await tx.financeCustomer.update({
      where: { userId: profile.id },
      data: {
        bankingProvider: 'flutterwave',
        bankStatus: 'PROCESSING',
        identityRef: `${fixturePrefix}${randomUUID()}`,
        identityHash: null,
      },
    });
    await audit(tx, 'finance.sandbox.bank.claim');
    return claimed;
  });
  if (customer.bankStatus !== 'READY') {
    const created =
      adoptedDva?.response.data ??
      (await flutterwave.call('/virtual-account-numbers', 'POST', {
        email: profile.email,
        currency: 'NGN',
        tx_ref: reference,
        is_permanent: true,
        firstname: 'Nibby',
        lastname: 'Certifier',
        bvn: '22222223883',
        phonenumber: profile.phone,
        bank_code: settings.finance.flutterwavePreferredBank,
      }));
    if (!created?.order_ref || !/^\d{10}$/.test(created.account_number))
      throw new Error('DVA response needs reconciliation');
    const remote = await flutterwave.call(
      `/virtual-account-numbers/${encodeURIComponent(created.order_ref)}`,
    );
    if (remote.order_ref !== created.order_ref || remote.account_number !== created.account_number)
      throw new Error('DVA read-back mismatch; provisioning remains claimed');
    customer = await db.$transaction(async (tx) => {
      const updated = await tx.financeCustomer.update({
        where: { userId: profile.id },
        data: {
          bankAccountId: created.order_ref,
          bankAccountNumber: remote.account_number,
          bankAccountName: 'Nibby Certifier (sandbox fixture)',
          bankName: remote.bank_name,
          bankCode: settings.finance.flutterwavePreferredBank,
          bankStatus: 'READY',
        },
      });
      await audit(tx, 'finance.sandbox.bank.ready', { orderReference: created.order_ref });
      return updated;
    });
  }
  if (!customer.sudoId) {
    const claim = await db.financeCustomer.updateMany({
      where: { userId: profile.id, sudoStatus: 'PENDING' },
      data: { sudoStatus: 'PROCESSING' },
    });
    if (!claim.count)
      throw new Error('Cardholder provisioning must be reconciled; no POST repeated');
    // Sudo's documented sandbox cardholder fixture. Never presented as Flutterwave-verified KYC.
    const holder = await sudo.call('/customers', 'POST', {
      type: 'individual',
      name: 'John Doe',
      phoneNumber: profile.phone,
      emailAddress: profile.email,
      status: 'active',
      individual: {
        firstName: 'John',
        lastName: 'Doe',
        dob: '1990-01-15',
        identity: { type: 'BVN', number: '22212345678' },
      },
      billingAddress: {
        line1: '4 Barnawa Close',
        city: 'Barnawa',
        state: 'Kaduna',
        country: 'NG',
        postalCode: '800001',
      },
      metadata: { bondeUserId: profile.id, identityMode: 'SANDBOX_FIXTURE' },
    });
    if (!holder?._id) throw new Error('Cardholder response needs reconciliation');
    const remote = await sudo.call(`/customers/${encodeURIComponent(holder._id)}`);
    if (
      remote._id !== holder._id ||
      remote.emailAddress !== profile.email ||
      remote.metadata?.bondeUserId !== profile.id
    )
      throw new Error('Cardholder read-back mismatch; provisioning remains claimed');
    await db.$transaction(async (tx) => {
      await tx.financeCustomer.update({
        where: { userId: profile.id },
        data: { sudoId: holder._id, sudoStatus: 'READY', status: 'READY' },
      });
      await audit(tx, 'finance.sandbox.cardholder.ready', { providerReference: holder._id });
    });
  }
  return {
    environment: 'sandbox',
    identityMode: 'TEST_FIXTURE',
    bankReady: true,
    cardholderReady: true,
    productionKycChanged: false,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const option = (key) => {
    const i = args.indexOf(`--${key}`);
    return i < 0 ? undefined : args[i + 1];
  };
  const target = option('environment');
  if (!['preview', 'production'].includes(target) || !option('email'))
    throw new Error('Specify --environment preview|production and --email');
  const manifest = JSON.parse(readFileSync(option('file') || '.env.vercel.json', 'utf8'));
  Object.assign(process.env, manifest.shared, manifest[target]);
  const [
    { default: configuration },
    { ConfigService },
    { PrismaClient },
    { PrismaPg },
    { FlutterwaveClient },
    { SudoClient },
  ] = await Promise.all([
    import('../dist/config/configuration.js'),
    import('@nestjs/config'),
    import('@prisma/client'),
    import('@prisma/adapter-pg'),
    import('../dist/modules/finance/flutterwave.client.js'),
    import('../dist/modules/finance/providers.js'),
  ]);
  const settings = configuration();
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
    log: [],
  });
  try {
    const config = new ConfigService(settings);
    console.log(
      JSON.stringify(
        await onboardSandbox({
          settings,
          db,
          flutterwave: new FlutterwaveClient(config),
          sudo: new SudoClient(config),
          email: option('email'),
          adoptedDva: option('dva-result')
            ? JSON.parse(readFileSync(option('dva-result'), 'utf8'))
            : undefined,
        }),
      ),
    );
  } finally {
    await db.$disconnect();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await import('reflect-metadata');
  main().catch(() => {
    console.error(
      'Sandbox onboarding stopped. Check provider/claim status before retrying; no credentials logged.',
    );
    process.exitCode = 1;
  });
}
