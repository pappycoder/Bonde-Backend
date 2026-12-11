import { retiredPaymentVariables } from './payment-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import {
  normalize,
  effective,
  mergePulled,
  pushPlan,
  validateDeployment,
  databaseIdentity,
  formatEnvValue,
  assertPushTargets,
  pushPayload,
  pushBatch,
  listEnvironmentMetadata,
} from './env-vercel.mjs';
const base = () => ({
  version: 1,
  project: { kind: 'backend' },
  required: [],
  shared: { OPENAI_API_KEY: 'shared-secret' },
  preview: {},
  production: {},
});
test('shared records require every affected target and identical intended values', () => {
  const manifest = base();
  const record = [{ key: 'OPENAI_API_KEY', target: ['production', 'preview'] }];
  assert.doesNotThrow(() => assertPushTargets(manifest, ['preview', 'production'], record));
  assert.throws(() => assertPushTargets(manifest, ['preview'], record), /Split/);
  assert.throws(
    () =>
      assertPushTargets(
        manifest,
        ['preview', 'production'],
        [{ ...record[0], target: ['preview', 'production', 'development'] }],
      ),
    /Split/,
  );
  manifest.preview.OPENAI_API_KEY = 'different-preview-value';
  assert.throws(() => assertPushTargets(manifest, ['preview', 'production'], record), /Split/);
});
test('batch payload keeps equal values in independent environment records', () => {
  const m = base();
  m.preview.PUBLIC_URL = 'https://preview.example.com';
  m.production.PUBLIC_URL = 'https://production.example.com';
  const payload = pushPayload(m, ['preview', 'production']);
  assert.deepEqual(
    payload.find((p) => p.key === 'OPENAI_API_KEY'),
    {
      key: 'OPENAI_API_KEY',
      value: 'shared-secret',
      type: 'sensitive',
      target: ['preview'],
    },
  );
  assert.equal(payload.filter((p) => p.key === 'OPENAI_API_KEY').length, 2);
  assert.deepEqual(
    payload.filter((p) => p.key === 'PUBLIC_URL').map((p) => p.target),
    [['preview'], ['production']],
  );
});
test('batch requests serialize JSON, refuse redirects and hide server errors', async () => {
  const m = { ...base(), project: { id: 'project', orgId: 'team', kind: 'web' } };
  await pushBatch(m, ['preview'], 'test-token', async (url, options) => {
    assert.match(url, /^https:\/\/api.vercel.com\//);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(JSON.parse(options.body)[0].value, 'shared-secret');
    return { ok: true, json: async () => ({ failed: [] }) };
  });
  await assert.rejects(
    pushBatch(m, ['preview'], 'test-token', async () => ({
      ok: true,
      json: async () => ({ failed: [{ value: 'shared-secret' }] }),
    })),
    (error) => !error.message.includes('shared-secret') && /partial/.test(error.message),
  );
});
test('push uses the current CLI JSON option without exposing values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bonde-env-cli-'));
  try {
    const executable = join(dir, 'vercel');
    writeFileSync(
      executable,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'env' && args[1] === 'ls') {
  if (!args.includes('--json') || args.includes('--format')) process.exit(2);
  process.stdout.write(JSON.stringify({envs: []}));
}
`,
    );
    chmodSync(executable, 0o700);
    const manifest = {
      ...base(),
      project: { kind: 'web', id: 'test-project', orgId: 'test-team' },
    };
    const file = join(dir, 'manifest.json');
    writeFileSync(file, JSON.stringify(manifest));
    const script = new URL('./env-vercel.mjs', import.meta.url).pathname;
    const result = spawnSync(process.execPath, [script, 'push', '--file', file], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        BONDE_TARGET: 'preview',
        VERCEL_TOKEN: '',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Synced preview: OPENAI_API_KEY/);
    assert.doesNotMatch(result.stdout + result.stderr, /shared-secret/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('empty values never enter create/update plans and valid false/zero values survive', () => {
  const m = normalize({ ...base(), preview: { EMPTY: '', NULL: null, FLAG: false, COUNT: 0 } });
  assert.deepEqual(effective(m, 'preview'), {
    OPENAI_API_KEY: 'shared-secret',
    FLAG: 'false',
    COUNT: '0',
  });
  assert(!pushPlan(m, ['preview']).some((r) => ['EMPTY', 'NULL'].includes(r.key)));
  assert(!JSON.stringify(pushPlan(m, ['preview'])).includes('shared-secret'));
});
test('environment overrides shared values without leaking preview-only keys to production', () => {
  const m = normalize({
    ...base(),
    preview: { OPENAI_API_KEY: 'preview-key', SUDO_API_KEY: 'sandbox-only' },
  });
  assert.equal(effective(m, 'preview').OPENAI_API_KEY, 'preview-key');
  assert.equal(effective(m, 'production').OPENAI_API_KEY, 'shared-secret');
  assert.equal(effective(m, 'production').SUDO_API_KEY, undefined);
});
test('database, banking, auth and encryption variables cannot be shared', () => {
  for (const key of [
    'DATABASE_URL',
    'NEXT_PUBLIC_API_URL',
    'DIRECT_URL',
    'SUDO_API_KEY',
    'FLUTTERWAVE_SECRET_KEY',
    'CARD_ENCRYPTION_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'BONDE_JOBS_AUTH_TOKEN',
    'ALLOW_PRODUCTION_SANDBOX',
  ]) {
    assert.throws(() => normalize({ ...base(), shared: { [key]: '' } }), /cannot be shared/);
  }
});
test('pulling protected secrets preserves local values and records unreadable names', () => {
  const m = { ...base(), preview: { DATABASE_URL: 'local-known-value' } };
  mergePulled(m, 'preview', {
    DATABASE_URL: '[SENSITIVE]',
    DIRECT_URL: '[SENSITIVE]',
    PUBLIC_URL: 'https://api.example.com',
    VERCEL_TOKEN: 'ignore',
    VERCEL: '1',
    NX_DAEMON: 'false',
    TURBO_REMOTE_ONLY: 'true',
  });
  assert.equal(m.preview.DATABASE_URL, 'local-known-value');
  assert.equal(m.preview.DIRECT_URL, '');
  assert.equal(m.preview.VERCEL_TOKEN, undefined);
  for (const key of ['VERCEL', 'NX_DAEMON', 'TURBO_REMOTE_ONLY'])
    assert.equal(m.preview[key], undefined);
  assert.deepEqual(m._meta.unreadable.preview, ['DATABASE_URL', 'DIRECT_URL']);
  assert(!JSON.stringify(m).includes('[SENSITIVE]'));
});
test('placeholder secrets cannot be pushed as credential values', () => {
  assert.throws(
    () => normalize({ ...base(), preview: { OPENAI_API_KEY: '[SENSITIVE]' } }),
    /placeholder/,
  );
});
test('production deployment fails before mutation if required configuration is empty', () => {
  assert.throws(
    () => validateDeployment({ ...base(), required: ['DATABASE_URL'] }, 'production'),
    /Missing production/,
  );
});
function databaseManifest() {
  return {
    ...base(),
    required: ['DATABASE_URL', 'DIRECT_URL', 'SUPABASE_URL'],
    preview: {
      DATABASE_URL: 'postgresql://postgres.stage:password@aws.pooler.supabase.com:6543/postgres',
      SUPABASE_URL: 'https://stage.supabase.co',
    },
    production: {
      DATABASE_URL: 'postgresql://postgres.prod:password@aws.pooler.supabase.com:6543/postgres',
      DIRECT_URL: 'postgresql://postgres:password@db.prod.supabase.co:5432/postgres',
      SUPABASE_URL: 'https://prod.supabase.co',
    },
  };
}
test('identifies the same Supabase database through pooled/direct connections and ignores password changes', () => {
  const m = databaseManifest();
  assert.equal(
    databaseIdentity(m.production.DATABASE_URL),
    databaseIdentity(m.production.DIRECT_URL),
  );
  assert.equal(
    databaseIdentity('postgresql://user:one@db.example.com/app'),
    databaseIdentity('postgresql://other:two@db.example.com:5432/app'),
  );
  assert(validateDeployment(m, 'production'));
});
test('production cannot use staging database with different credentials', () => {
  const m = databaseManifest();
  m.production.DATABASE_URL = m.preview.DATABASE_URL;
  m.production.DIRECT_URL = 'postgresql://postgres:other@db.stage.supabase.co:5432/postgres';
  assert.throws(() => validateDeployment(m, 'production'), /distinct/);
});
test('migration and runtime URLs cannot point at different databases', () => {
  const m = databaseManifest();
  m.production.DIRECT_URL = 'postgresql://postgres:password@db.other.supabase.co/postgres';
  assert.throws(() => validateDeployment(m, 'production'), /same database/);
});
function productionSandboxManifest() {
  const m = databaseManifest();
  m.production = {
    ...m.production,
    DATABASE_URL: m.preview.DATABASE_URL,
    DIRECT_URL: 'postgresql://postgres:password@db.stage.supabase.co:5432/postgres',
    SUPABASE_URL: m.preview.SUPABASE_URL,
    ALLOW_PRODUCTION_SANDBOX: 'true',
    BONDE_PAYMENTS_ENABLED: 'true',
    BONDE_PAYMENTS_ENVIRONMENT: 'sandbox',
    FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-fixture-X',
    FLUTTERWAVE_WEBHOOK_SIGNING_SECRET: 'fixture-webhook-secret',
    FLUTTERWAVE_DVA_PREFERRED_BANK: '090567',
    SUDO_BASE_URL: 'https://api.sandbox.sudo.cards',
  };
  return m;
}
test('explicit production sandbox exception permits the shared development database and Auth', () => {
  assert(validateDeployment(productionSandboxManifest(), 'production'));
  const m = productionSandboxManifest();
  m._meta = {
    stagingDatabaseFingerprint: databaseIdentity(m.preview.DATABASE_URL),
    stagingSupabaseUrl: m.preview.SUPABASE_URL,
  };
  m.preview = {};
  assert(validateDeployment(m, 'production'));
});
test('removing the production sandbox exception restores database and Auth isolation', () => {
  for (const flag of ['', 'false']) {
    const m = productionSandboxManifest();
    m.production.ALLOW_PRODUCTION_SANDBOX = flag;
    assert.throws(() => validateDeployment(m, 'production'), /distinct/);
    m.production.DATABASE_URL =
      'postgresql://postgres.prod:password@aws.pooler.supabase.com/postgres';
    m.production.DIRECT_URL = 'postgresql://postgres:password@db.prod.supabase.co/postgres';
    assert.throws(() => validateDeployment(m, 'production'), /separate Supabase Auth/);
  }
});
test('production sandbox exception refuses live or unspecified provider settings', () => {
  for (const [key, value] of [
    ['BONDE_PAYMENTS_ENVIRONMENT', 'production'],
    ['BONDE_PAYMENTS_ENVIRONMENT', ''],
    ['SUDO_BASE_URL', 'https://api.sudo.cards'],
    ['SUDO_BASE_URL', ''],
  ]) {
    const m = productionSandboxManifest();
    m.production[key] = value;
    assert.throws(() => validateDeployment(m, 'production'), /explicit sandbox provider/);
  }
});
test('production sandbox exception still rejects mismatched runtime and migration databases', () => {
  const m = productionSandboxManifest();
  m.production.DIRECT_URL = 'postgresql://postgres:password@db.other.supabase.co/postgres';
  assert.throws(() => validateDeployment(m, 'production'), /same database/);
});
test('mobile manifests cannot carry server credentials', () => {
  assert.throws(
    () =>
      normalize({
        ...base(),
        project: { kind: 'mobile' },
        shared: {},
        preview: { OPENAI_API_KEY: 'secret' },
      }),
    /Unsupported mobile/,
  );
});

test('manifest ignores legacy secret overrides and explicit prepared files remain authoritative', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bonde-env-test-'));
  try {
    const file = join(dir, '.env.vercel.json');
    const output = join(dir, 'export.env');
    const m = {
      ...base(),
      project: { kind: 'web', repository: 'test/test', id: 'test-project' },
      shared: {},
      required: ['PUBLIC_URL'],
      preview: { PUBLIC_URL: 'https://old.example.com' },
    };
    const env = {
      ...process.env,
      BONDE_ENV_JSON: JSON.stringify(m),
      BONDE_PUBLIC_URL: 'https://new.example.com',
      GITHUB_ENV: join(dir, 'github-env'),
      GITHUB_REF_NAME: 'staging',
      GITHUB_REPOSITORY: 'test/test',
      VERCEL_PROJECT_ID: 'test-project',
    };
    const script = new URL('./env-vercel.mjs', import.meta.url).pathname;
    const prepared = spawnSync(process.execPath, [script, 'prepare', '--environment', 'preview'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).preview.PUBLIC_URL, m.preview.PUBLIC_URL);
    // An explicit validated file remains authoritative for later deployment steps.
    const selected = JSON.parse(readFileSync(file, 'utf8'));
    selected.preview.PUBLIC_URL = 'https://new.example.com';
    writeFileSync(file, JSON.stringify(selected));
    delete env.BONDE_PUBLIC_URL;
    const exported = spawnSync(
      process.execPath,
      [script, 'export', '--environment', 'preview', '--file', file, '--output', output],
      { cwd: dir, env, encoding: 'utf8' },
    );
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(readFileSync(output, 'utf8'), /new\.example\.com/);
    assert.doesNotMatch(readFileSync(output, 'utf8'), /old\.example\.com/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('public frontend prefixes reject server database credentials', () => {
  for (const key of ['PUBLIC_DATABASE_URL', 'NEXT_PUBLIC_DATABASE_URL']) {
    assert.throws(
      () =>
        normalize({
          ...base(),
          project: { kind: 'web' },
          preview: { [key]: 'postgresql://private.example/db' },
        }),
      /Server credential/,
    );
  }
});

test('environment exports preserve JSON, multiline secrets, quotes, comments and literal escapes', () => {
  const values = [
    JSON.stringify({ private_key: 'first\\nsecond', client_email: 'fixture@example.com' }),
    '-----BEGIN KEY-----\nline\n-----END KEY-----\n',
    'O\'Reilly says "hello"',
    'literal\\nvalue',
    'a#b',
    ' padded ',
    '\n',
  ];
  for (const value of values)
    assert.equal(parseEnv('VALUE=' + formatEnvValue(value) + '\n').VALUE, value);
  assert.throws(() => formatEnvValue('null\0byte'), /cannot be represented/);
});

test('CI reads metadata directly without decrypting or retaining values', async () => {
  const m = { ...base(), project: { id: 'project', orgId: 'team', kind: 'web' } };
  const rows = await listEnvironmentMetadata(m, 'test-token', async (url, options) => {
    assert.equal(new URL(url).searchParams.get('decrypt'), 'false');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    return {
      ok: true,
      json: async () => ({ envs: [{ key: 'KEY', target: ['preview'], value: 'secret' }] }),
    };
  });
  assert.deepEqual(rows, [{ key: 'KEY', target: ['preview'] }]);
  for (const status of [401, 403, 404, 429, 500]) {
    await assert.rejects(
      listEnvironmentMetadata(m, 'secret', async () => ({
        ok: false,
        status,
        json: async () => {
          throw new Error('secret');
        },
      })),
      (error) => error.message.includes(`HTTP ${status}`) && !error.message.includes('secret'),
    );
  }
  await assert.rejects(
    listEnvironmentMetadata(m, 'secret', async () => ({
      ok: true,
      json: async () => ({ envs: [{ key: 'KEY', target: 'preview', value: 'secret' }] }),
    })),
    /invalid metadata/,
  );
  await assert.rejects(
    listEnvironmentMetadata(m, 'secret', async () => {
      throw new Error('secret');
    }),
    (error) => /network failure/.test(error.message) && !error.message.includes('secret'),
  );
});

test('Flutterwave secrets cannot be shared across environments or exported in a public build', () => {
  const shared = base();
  shared.shared.FLUTTERWAVE_SECRET_KEY = 'FLWSECK_TEST-fixture-X';
  assert.throws(() => normalize(shared), /Environment-specific/);
  const publicBuild = base();
  publicBuild.preview.NEXT_PUBLIC_FLUTTERWAVE_SECRET_KEY = 'FLWSECK_TEST-fixture-X';
  assert.throws(() => normalize(publicBuild), /Server credential/);
});

// Refuse stale pulls/manifests before they can restore old aliases or credentials.
test('retired payment variables cannot re-enter a manifest', () => {
  for (const key of Object.keys(retiredPaymentVariables)) {
    const m = {
      version: 1,
      project: { kind: 'backend' },
      shared: {},
      preview: { [key]: 'do-not-log-this-value' },
      production: {},
    };
    assert.throws(
      () => normalize(m),
      (error) => error.message.includes(key) && !error.message.includes('do-not-log-this-value'),
    );
  }
});

test('Flutterwave validation applies without a selectable banking provider', () => {
  const m = productionSandboxManifest();
  delete m.production.FLUTTERWAVE_SECRET_KEY;
  assert.throws(() => validateDeployment(m, 'production'), /matching key/);
  m.production.FLUTTERWAVE_SECRET_KEY = 'FLWSECK-fixture-X';
  assert.throws(() => validateDeployment(m, 'production'), /key does not match/);
});

test('renamed job and issuer credentials cannot enter a public build', () => {
  for (const key of [
    'NEXT_PUBLIC_BONDE_JOBS_AUTH_TOKEN',
    'NEXT_PUBLIC_SUDO_WEBHOOK_AUTH_TOKEN',
    'NEXT_PUBLIC_SUDO_API_KEY',
    'NEXT_PUBLIC_FLUTTERWAVE_WEBHOOK_SIGNING_SECRET',
  ]) {
    const m = {
      version: 1,
      project: { kind: 'web' },
      shared: {},
      preview: { [key]: 'private-value' },
      production: {},
    };
    assert.throws(() => normalize(m), /Server credential/);
  }
});

test('Flutterwave validates the configured dashboard webhook secret hash', () => {
  const m = productionSandboxManifest();
  delete m.production.FLUTTERWAVE_WEBHOOK_SIGNING_SECRET;
  assert.doesNotThrow(() => validateDeployment(m, 'production'));
  m.production.FLUTTERWAVE_WEBHOOK_SIGNING_SECRET = 'short';
  assert.throws(() => validateDeployment(m, 'production'), /WEBHOOK_SIGNING_SECRET/);
});

test('rejects all retired provider variables, including Safe Haven variants', () => {
  for (const key of ['PAYSTACK_PUBLIC_KEY', 'SAFEHAVEN_CLIENT_ID', 'SAFE_HAVEN_PRIVATE_KEY']) {
    const manifest = base();
    manifest.preview[key] = 'fixture';
    assert.throws(() => normalize(manifest), /Retired payment variable/);
  }
});

test('retired SMS variables cannot re-enter a manifest', () => {
  for (const key of ['TERMII_API_KEY', 'TERMII_SENDER_ID']) {
    const manifest = base();
    manifest.shared[key] = 'retired';
    assert.throws(() => normalize(manifest), /Retired SMS variable/);
  }
});

test('Flutterwave OTP sender branding can be shared while its credential remains isolated', () => {
  const manifest = base();
  manifest.shared.FLUTTERWAVE_OTP_SENDER = 'Bonde';
  assert.doesNotThrow(() => normalize(manifest));
  manifest.shared.FLUTTERWAVE_SECRET_KEY = 'FLWSECK_TEST-fixture';
  assert.throws(() => normalize(manifest), /Environment-specific variable/);
});
