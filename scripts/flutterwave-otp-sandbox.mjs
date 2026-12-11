import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const endpoint = 'https://api.flutterwave.com/v3/otps';

/** Provider-contract test only. Never connects to Bonde or changes a profile. */
export async function testSandboxOtp(vars, customer, request = fetch) {
  if (
    vars.BONDE_PAYMENTS_ENVIRONMENT !== 'sandbox' ||
    !vars.FLUTTERWAVE_SECRET_KEY?.startsWith('FLWSECK_TEST-')
  ) {
    throw new Error('Sandbox environment and Flutterwave test key are required');
  }
  if (!customer.email || !/^\+?[1-9]\d{6,14}$/.test(customer.phone ?? '')) {
    throw new Error('Provide an authorized email and international phone number');
  }
  const call = async (url, body) => {
    try {
      const response = await request(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + vars.FLUTTERWAVE_SECRET_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      return { http: response.status, ok: response.ok, body: await response.json() };
    } catch {
      // Never print transport errors, headers, provider bodies, references or codes.
      throw new Error('Sandbox OTP transport or response failure');
    }
  };
  const created = await call(endpoint, {
    length: 6,
    customer: { name: 'Bonde QA', email: customer.email, phone: customer.phone.replace(/^\+/, '') },
    sender: vars.FLUTTERWAVE_OTP_SENDER || 'Bonde',
    send: false,
    medium: ['sms'],
    expiry: 5,
  });
  if (!created.ok || created.body?.status !== 'success') {
    const funding = /insufficient funds.*NGN/i.test(String(created.body?.message ?? ''));
    return {
      status: 'BLOCKED',
      stage: 'create',
      http: created.http,
      reason: funding ? 'MERCHANT_NGN_FUNDING_REQUIRED' : 'PROVIDER_REJECTED',
      deliveryRequested: false,
      bondeProfileChanged: false,
    };
  }
  const rows = Array.isArray(created.body.data) ? created.body.data : [];
  const sms = rows.filter((row) => row?.medium === 'sms');
  const row = sms.length === 1 ? sms[0] : null;
  if (
    !row ||
    typeof row.reference !== 'string' ||
    !row.reference.trim() ||
    row.reference.length > 128 ||
    typeof row.otp !== 'string' ||
    !/^\d{6}$/.test(row.otp) ||
    !(Date.parse(row.expiry) > Date.now())
  ) {
    return {
      status: 'BLOCKED',
      stage: 'create',
      reason: 'INVALID_SANDBOX_CHALLENGE',
      deliveryRequested: false,
      bondeProfileChanged: false,
    };
  }
  // The sandbox-only response code is held in memory for this provider test.
  // It is never returned to the app or used to establish phone ownership.
  const url = endpoint + '/' + encodeURIComponent(row.reference) + '/validate';
  const wrong = row.otp === '000000' ? '111111' : '000000';
  const invalid = await call(url, { otp: wrong });
  if (
    ![200, 400].includes(invalid.http) ||
    invalid.body?.status !== 'error' ||
    !/invalid|incorrect|wrong|not valid/i.test(String(invalid.body?.message ?? ''))
  ) {
    return {
      status: 'FAIL',
      stage: 'wrong-code',
      http: invalid.http,
      reason: 'WRONG_CODE_NOT_REJECTED_AS_EXPECTED',
      bondeProfileChanged: false,
    };
  }
  const valid = await call(url, { otp: row.otp });
  row.otp = undefined;
  return {
    status: valid.ok && valid.body?.status === 'success' ? 'PASS' : 'FAIL',
    stage: 'validate',
    http: valid.http,
    wrongCodeRejected: true,
    deliveryRequested: false,
    bondeProfileChanged: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const option = (name) => args[args.indexOf(name) + 1];
    if (!args.includes('--environment') || !args.includes('--email') || !args.includes('--phone'))
      throw new Error('Required: --environment preview|production --email ADDRESS --phone E164');
    const target = option('--environment');
    if (!['preview', 'production'].includes(target))
      throw new Error('Invalid manifest environment');
    const manifest = JSON.parse(readFileSync(resolve('.env.vercel.json'), 'utf8'));
    const result = await testSandboxOtp(
      { ...manifest.shared, ...manifest[target] },
      { email: option('--email'), phone: option('--phone') },
    );
    console.log(JSON.stringify(result));
    process.exitCode = result.status === 'PASS' ? 0 : result.status === 'BLOCKED' ? 2 : 1;
  } catch {
    console.error(
      'Sandbox OTP test refused or failed; check arguments, test credentials and connectivity. No secret output.',
    );
    process.exitCode = 1;
  }
}
