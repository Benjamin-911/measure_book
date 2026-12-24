// Proves a logged-in user cannot insert or update tryons, and cannot upload
// or overwrite a result file, using only the anon key.
//
// Does not use the service-role key. Does not print tokens or keys.
//
// From the repo root, after schema-tryons.sql has been applied:
//
//   $env:TRYON_TEST_EMAIL='you@example.com'
//   $env:TRYON_TEST_PASSWORD='your-password'
//   node scripts/tryon-direct-write-check.mjs
//
// Or set TRYON_TEST_ACCESS_TOKEN instead of the email and password.

import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';

const PUBLIC_KEYS = ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'];

function loadPublicEnv() {
  const found = {};
  for (const file of ['.env.local', '.env']) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 1) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!PUBLIC_KEYS.includes(key) || found[key]) continue;
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (value) found[key] = value;
    }
  }
  for (const key of PUBLIC_KEYS) {
    if (!found[key] && process.env[key]) found[key] = process.env[key];
  }
  return found;
}

function errorText(error) {
  return [error?.message, error?.details, error?.hint, error?.code, error?.statusCode, error?.error]
    .filter((part) => part != null && part !== '')
    .join(' ')
    .replace(/eyJ[A-Za-z0-9_-]{10,}/g, '[redacted]')
    .slice(0, 240);
}

function reachedTable(error) {
  return /TRYON_LIMIT|TRYON_GLOBAL|TRYON_ALREADY|TRYON_IMMUTABLE|foreign key|violates check|duplicate key|violates not-null/i.test(errorText(error));
}

function isBlocked(error) {
  return /permission denied|row-level security|violates row-level security|42501|unauthorized|not authorized|403/i.test(errorText(error));
}

const results = [];
function pass(name) {
  results.push({ name, ok: true });
  console.log('PASS:', name);
}
function fail(name, detail) {
  results.push({ name, ok: false });
  console.error('FAIL:', name, detail ? `— ${detail}` : '');
}

function wroteSomething(data) {
  if (!data) return false;
  if (Array.isArray(data)) return data.length > 0;
  if (typeof data === 'object') return Boolean(data.id || data.path || data.Key || data.fullPath);
  return true;
}

function assertBlocked(name, { data, error }) {
  const wrote = wroteSomething(data);
  if (wrote) {
    fail(name, 'the write returned a row, so it was not blocked');
    return false;
  }
  if (!error) {
    fail(name, 'no error. The insert/update grant may still be present.');
    return false;
  }
  if (reachedTable(error)) {
    fail(name, `the write reached the table (${errorText(error)})`);
    return false;
  }
  if (!isBlocked(error)) {
    fail(name, `unexpected error (${errorText(error)})`);
    return false;
  }
  pass(name);
  return true;
}

const env = loadPublicEnv();
if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY in .env.local or .env.');
  process.exit(2);
}

const anon = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

let accessToken = (process.env.TRYON_TEST_ACCESS_TOKEN || '').trim();
if (!accessToken) {
  const email = process.env.TRYON_TEST_EMAIL;
  const password = process.env.TRYON_TEST_PASSWORD;
  if (!email || !password) {
    console.error('Set TRYON_TEST_ACCESS_TOKEN, or TRYON_TEST_EMAIL and TRYON_TEST_PASSWORD.');
    process.exit(2);
  }
  const { data, error } = await anon.auth.signInWithPassword({ email, password });
  if (error || !data?.session?.access_token) {
    console.error('Sign-in failed:', error?.message || 'no session');
    process.exit(2);
  }
  accessToken = data.session.access_token;
}

const userClient = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
  global: { headers: { Authorization: `Bearer ${accessToken}` } },
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

const { data: userData, error: userErr } = await userClient.auth.getUser(accessToken);
if (userErr || !userData?.user?.id) {
  console.error('Could not read the signed-in user:', userErr?.message || 'no user');
  process.exit(2);
}
const userId = userData.user.id;

const listed = await userClient.from('tryons').select('id').limit(1);
if (listed.error) {
  fail('select own tryons still allowed', errorText(listed.error));
} else {
  pass('select own tryons still allowed');
}

const probeClientId = '00000000-0000-4000-8000-000000000099';
await assertBlocked('direct insert is blocked', await userClient
  .from('tryons')
  .insert({
    user_id: userId,
    client_id: probeClientId,
    title: 'direct-write-probe',
    status: 'pending',
    is_mock: false,
  })
  .select('id')
  .maybeSingle());

const missingId = '00000000-0000-4000-8000-000000000099';
await assertBlocked('direct update is blocked', await userClient
  .from('tryons')
  .update({ error_message: 'direct-write-probe' })
  .eq('id', missingId)
  .select('id'));

await assertBlocked('direct delete is blocked', await userClient
  .from('tryons')
  .delete()
  .eq('id', missingId)
  .select('id'));

const probePath = `${userId}/direct-write-probe/blocked.jpg`;
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const upload = await userClient.storage.from('tryon-results').upload(probePath, jpeg, {
  contentType: 'image/jpeg',
  upsert: false,
});
assertBlocked('direct storage upload is blocked', { data: upload.data, error: upload.error });

const overwrite = await userClient.storage.from('tryon-results').upload(probePath, jpeg, {
  contentType: 'image/jpeg',
  upsert: true,
});
assertBlocked('direct storage overwrite is blocked', { data: overwrite.data, error: overwrite.error });

const folder = await userClient.storage.from('tryon-results').list(`${userId}/direct-write-probe`);
const leaked = (folder.data || []).some((entry) => entry?.name === 'blocked.jpg');
if (leaked) {
  fail('probe object was not stored', 'blocked.jpg exists; remove it in the SQL editor or storage UI');
} else if (folder.error && !isBlocked(folder.error) && !/not found/i.test(errorText(folder.error))) {
  fail('probe folder listing', errorText(folder.error));
} else {
  pass('probe object was not stored');
}

const failed = results.filter((item) => !item.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
