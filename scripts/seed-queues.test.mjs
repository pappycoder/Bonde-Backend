import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { seedQueueDeployment } from './seed-queues.mjs';

const manifest = () => ({
  version: 1,
  project: { kind: 'backend', id: 'project', orgId: 'team' },
  shared: {},
  production: {},
  preview: {
    DATABASE_URL: 'postgresql://user:password@db.example/test',
    DIRECT_URL: 'postgresql://user:password@db.example/test',
    BONDE_JOB_MODE: 'queue',
    FINANCE_JOB_TOKEN: 'private-machine-credential',
  },
});
test('refuses to send the machine credential to another project', () => {
  let calls = 0;
  assert.throws(
    () =>
      seedQueueDeployment(manifest(), 'preview', 'https://example.vercel.app', undefined, () => {
        calls++;
        return { status: 0, stdout: JSON.stringify({ projectId: 'foreign', readyState: 'READY' }) };
      }),
    /does not match/,
  );
  assert.equal(calls, 1);
});
test('uses a private temporary header file and removes it after a successful seed', () => {
  let headerFile;
  const result = seedQueueDeployment(
    manifest(),
    'preview',
    'https://example.vercel.app',
    ['reminders'],
    (_command, args) => {
      assert(!args.join(' ').includes('private-machine-credential'));
      if (args[0] === 'api')
        return {
          status: 0,
          stdout: JSON.stringify({ projectId: 'project', readyState: 'READY', target: null }),
        };
      headerFile = args[args.indexOf('--header') + 1].slice(1);
      assert.equal(statSync(headerFile).mode & 0o777, 0o600);
      assert(readFileSync(headerFile, 'utf8').includes('private-machine-credential'));
      return { status: 0, stdout: '{"scheduled":true}\nHTTP_STATUS:200\n' };
    },
  );
  assert.deepEqual(result, { scheduled: true });
  assert(!existsSync(headerFile));
});
test('passes the CI token to Vercel before the curl option separator', () => {
  const previous = process.env.VERCEL_TOKEN;
  process.env.VERCEL_TOKEN = 'test-ci-token';
  try {
    seedQueueDeployment(
      manifest(),
      'preview',
      'https://example.vercel.app',
      ['reminders'],
      (_command, args) => {
        if (args[0] === 'api')
          return {
            status: 0,
            stdout: JSON.stringify({ projectId: 'project', readyState: 'READY' }),
          };
        assert(args.indexOf('--token') < args.indexOf('--'));
        return { status: 0, stdout: '{"scheduled":true}\nHTTP_STATUS:200\n' };
      },
    );
  } finally {
    if (previous === undefined) delete process.env.VERCEL_TOKEN;
    else process.env.VERCEL_TOKEN = previous;
  }
});

function productionManifest() {
  const m = manifest();
  m.project.kind = 'web';
  m.production = { ...m.preview, PUBLIC_URL: 'https://api.example.test' };
  return m;
}
test('a full production seed refuses a superseded deployment before sending the machine credential', () => {
  let calls = 0;
  assert.throws(
    () =>
      seedQueueDeployment(
        productionManifest(),
        'production',
        'https://old.vercel.app',
        undefined,
        (_command, args) => {
          assert.equal(args[0], 'api');
          calls++;
          return {
            status: 0,
            stdout: JSON.stringify({
              id: calls === 1 ? 'old' : 'current',
              projectId: 'project',
              readyState: 'READY',
              target: 'production',
            }),
          };
        },
      ),
    /currently published/,
  );
  assert.equal(calls, 2);
});
test('a full production seed activates only after verifying the canonical domain points to the same ready project deployment', () => {
  let calls = 0;
  const result = seedQueueDeployment(
    productionManifest(),
    'production',
    'https://current.vercel.app',
    undefined,
    (_command, args) => {
      calls++;
      if (args[0] === 'api') {
        if (calls === 2) assert.match(args[1], /api\.example\.test/);
        return {
          status: 0,
          stdout: JSON.stringify({
            id: 'current',
            projectId: 'project',
            readyState: 'READY',
            target: 'production',
          }),
        };
      }
      assert.equal(calls, 3);
      return { status: 0, stdout: '{"scheduled":true}\nHTTP_STATUS:200\n' };
    },
  );
  assert.deepEqual(result, { scheduled: true });
});
