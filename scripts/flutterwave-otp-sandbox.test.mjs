import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testSandboxOtp } from './flutterwave-otp-sandbox.mjs';

const vars = {
  BONDE_PAYMENTS_ENVIRONMENT: 'sandbox',
  FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-fixture',
};
const customer = { email: 'qa@example.com', phone: '+2348000000003' };
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
const challenge = () => ({
  status: 'success',
  data: [
    {
      medium: 'sms',
      reference: 'private-reference',
      otp: '001234',
      expiry: new Date(Date.now() + 300000).toISOString(),
    },
  ],
});

test('sandbox contract loop rejects a wrong code and validates a leading-zero code without delivery or disclosure', async () => {
  const calls = [];
  const responses = [
    reply(challenge()),
    reply({ status: 'error', message: 'Invalid OTP' }, 400),
    reply({ status: 'success', data: null }),
  ];
  const result = await testSandboxOtp(vars, customer, async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return responses.shift();
  });
  assert.equal(result.status, 'PASS');
  assert.equal(calls[0].body.send, false);
  assert.deepEqual(calls[0].body.medium, ['sms']);
  assert.equal(calls[2].body.otp, '001234');
  assert.equal(result.bondeProfileChanged, false);
  assert(!JSON.stringify(result).includes('001234'));
  assert(!JSON.stringify(result).includes('private-reference'));
});
test('live key or production mode is refused before network access', async () => {
  for (const v of [
    { ...vars, FLUTTERWAVE_SECRET_KEY: 'FLWSECK-live' },
    { ...vars, BONDE_PAYMENTS_ENVIRONMENT: 'production' },
  ]) {
    await assert.rejects(
      testSandboxOtp(v, customer, () => assert.fail('Network forbidden')),
      /Sandbox/,
    );
  }
});
test('funding rejection is blocked, not a simulated pass', async () => {
  const r = await testSandboxOtp(vars, customer, async () =>
    reply({ status: 'error', message: "Insufficient funds in merchant's NGN wallet" }, 400),
  );
  assert.equal(r.status, 'BLOCKED');
  assert.equal(r.reason, 'MERCHANT_NGN_FUNDING_REQUIRED');
});
test('missing code or expired challenge never reaches validation', async () => {
  for (const edit of [
    (r) => {
      delete r.otp;
    },
    (r) => {
      r.expiry = '2020-01-01';
    },
  ]) {
    const c = challenge();
    edit(c.data[0]);
    let count = 0;
    const r = await testSandboxOtp(vars, customer, async () => {
      count++;
      return reply(c);
    });
    assert.equal(r.status, 'BLOCKED');
    assert.equal(count, 1);
  }
});
test('wrong-code acceptance fails the test instead of claiming success', async () => {
  let count = 0;
  const r = await testSandboxOtp(vars, customer, async () =>
    reply(count++ === 0 ? challenge() : { status: 'success' }),
  );
  assert.equal(r.status, 'FAIL');
  assert.equal(r.stage, 'wrong-code');
  assert.equal(count, 2);
});
test('failed validation and transport failures do not leak provider data', async () => {
  let count = 0;
  const r = await testSandboxOtp(vars, customer, async () => {
    count++;
    return count === 1
      ? reply(challenge())
      : reply({ status: 'error', message: 'Invalid OTP' }, 400);
  });
  assert.equal(r.status, 'FAIL');
  await assert.rejects(
    testSandboxOtp(vars, customer, () => {
      throw new Error('secret 001234');
    }),
    /Sandbox OTP transport or response failure/,
  );
});
