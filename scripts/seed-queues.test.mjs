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
