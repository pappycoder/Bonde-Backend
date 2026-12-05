import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { PaystackClient } from '../dist/modules/finance/paystack.client.js';
import configuration from '../dist/config/configuration.js';
import { SudoClient, ProviderError } from '../dist/modules/finance/providers.js';

const settings = configuration();
if (
  settings.finance.environment !== 'sandbox' ||
  settings.finance.sudoBaseUrl !== 'https://api.sandbox.sudo.cards'
) {
  throw new Error('Only the explicit Sudo and Paystack sandbox endpoints are permitted');
}
const config = new ConfigService(settings);
const sudo = new SudoClient(config),
  paystack = new PaystackClient(config);
const checks = [];
class PreflightBlocked extends Error {}
async function check(name, action) {
  try {
    checks.push({ name, status: 'PASS', ...(await action()) });
  } catch (error) {
    checks.push({
      name,
      status: 'BLOCKED',
      reason:
        error instanceof ProviderError
          ? `Provider HTTP ${error.status || 'unreachable'}`
          : error instanceof PreflightBlocked
            ? error.message
            : 'Provider access or credential validation failed',
    });
  }
}
if (settings.finance.bankingProvider === 'paystack') {
  const paystack = new PaystackClient(config);
  await check('Paystack sandbox authentication and banks', async () => {
    const banks = await paystack.banks();
    return { bankCount: banks.length };
  });
  await check('Paystack sandbox balance access', async () => {
    const rows = await paystack.call('/balance');
    if (!Array.isArray(rows)) throw new PreflightBlocked('Balance unavailable');
    return { balanceAccess: true };
  });
  await check('Paystack dedicated-account eligibility', async () => {
    const providers = await paystack.call('/dedicated_account/available_providers');
    if (
      !Array.isArray(providers) ||
      !providers.some((row) => row?.provider_slug === settings.finance.paystackPreferredBank)
    )
      throw new PreflightBlocked('Configured DVA provider is not enabled for this integration');
    return { configuredProviderAvailable: true };
  });
}
await check('Sudo sandbox settlement accounts', async () => {
  const accounts = await sudo.call('/accounts?page=0&limit=100');
  if (!Array.isArray(accounts) || !accounts.length)
    throw new PreflightBlocked('No Sudo sandbox settlement accounts exist');
  if (!settings.finance.ngnSettlementId)
    throw new PreflightBlocked('Missing configured Sudo NGN settlement account');
  // Account-list balances can lag simulator funding. Use the dedicated balance endpoint.
  const balance = await sudo.call(
    `/accounts/${encodeURIComponent(settings.finance.ngnSettlementId)}/balance`,
  );
  const raw = balance.availableBalance;
  if (
    !['number', 'string'].includes(typeof raw) ||
    String(raw).trim() === '' ||
    !Number.isFinite(Number(raw))
  )
    throw new PreflightBlocked('Sudo settlement balance could not be verified');
  if (Number(raw) <= 0) throw new PreflightBlocked('Sudo settlement has no available funds');
  return {
    accountCount: accounts.length,
    ngnAccountCount: accounts.filter((row) => row.currency === 'NGN').length,
    configuredSettlementHasBalance: true,
  };
});
await check('Sudo sandbox funding gateway', async () => {
  if (!settings.finance.ngnFundingSourceId) throw new PreflightBlocked('Missing funding source');
  const source = await sudo.call(
    `/fundingsources/${encodeURIComponent(settings.finance.ngnFundingSourceId)}`,
  );
  if (
    source.type !== 'gateway' ||
    source.status !== 'active' ||
    source.jitGateway?.authorizeByDefault !== false ||
    source.jitGateway?.url !== `${settings.publicUrl.replace(/\/$/, '')}/api/finance/webhooks/sudo`
  ) {
    throw new PreflightBlocked(
      'An active gateway with authorizeByDefault=false and a matching public callback is required',
    );
  }
  return { gatewayValidated: true };
});
const missing = ['PAYSTACK_SECRET_KEY', 'SUDO_NGN_SETTLEMENT_ACCOUNT_ID'].filter(
  (name) => !process.env[name],
);
if (!settings.publicUrl.startsWith('https://'))
  missing.push('PUBLIC_URL (public HTTPS callback origin)');
console.log(JSON.stringify({ environment: 'sandbox', checks, missing }, null, 2));
if (checks.some((check) => check.status !== 'PASS') || missing.length) process.exitCode = 1;
