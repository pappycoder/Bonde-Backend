import { readFileSync } from 'node:fs';
import { effective, normalize } from './env-vercel.mjs';
const args = process.argv.slice(2);
const target = args[args.indexOf('--environment') + 1];
if (!['preview', 'production'].includes(target)) throw new Error('Select --environment preview|production');
const c = effective(normalize(JSON.parse(readFileSync('.env.vercel.json', 'utf8'))), target);
const base = new URL(c.SUPABASE_URL);
if (base.protocol !== 'https:' || !c.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Configured HTTPS storage and service role are required');
const url = `${base.origin}/storage/v1/bucket/bonde-chat-files`;
const headers = { Authorization: `Bearer ${c.SUPABASE_SERVICE_ROLE_KEY}`, apikey: c.SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': 'application/json' };
const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
const current = await response.json().catch(() => ({}));
const missing = response.status === 404 || current.statusCode === '404';
if (!response.ok && !missing) throw new Error('Cannot inspect storage configuration; no credentials logged');
const desired = {
  public: false,
  file_size_limit: Math.max(Number(current.file_size_limit) || 0, 15 * 1024 * 1024),
  allowed_mime_types: [...new Set([...(current.allowed_mime_types ?? []), 'image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'audio/mp4'])],
};
console.log(JSON.stringify({ target, bucket: 'bonde-chat-files', exists: !missing, public: current.public ?? null, desiredPublic: false, allowsAudio: current.allowed_mime_types?.includes('audio/mp4') ?? false, apply: args.includes('--apply') }));
if (args.includes('--apply')) {
  const result = await fetch(missing ? `${base.origin}/storage/v1/bucket` : url, { method: missing ? 'POST' : 'PUT', headers, body: JSON.stringify(missing ? { id: 'bonde-chat-files', name: 'bonde-chat-files', ...desired } : desired), redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!result.ok) throw new Error('Storage configuration update failed; no credentials logged');
  console.log('Private chat storage configured; no objects were deleted.');
}
