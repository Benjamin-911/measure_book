// Proves upload checks reject the wrong bytes, a client the user does not own,
// and an image id the user did not upload. Also checks mock upload ids are
// unique and that a 429 error string is what the form displays.
//
// Local checks always run. They do not use the database.
//
// HTTP checks run when these are set, after schema-tryon-uploads.sql is applied
// and the app is running:
//
//   $env:TRYON_TEST_EMAIL='you@example.com'
//   $env:TRYON_TEST_PASSWORD='your-password'
//   $env:TRYON_API_BASE='http://localhost:3000'
//   node scripts/tryon-upload-security-check.mjs
//
// Optional: TRYON_OTHER_EMAIL and TRYON_OTHER_PASSWORD for a real second account.
// The script does not print tokens or keys.

import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const PUBLIC_KEYS = ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'];
const results = [];

function pass(name) {
  results.push({ name, ok: true });
  console.log('PASS:', name);
}
function fail(name, detail) {
  results.push({ name, ok: false });
  console.error('FAIL:', name, detail ? `— ${detail}` : '');
}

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

const dir = mkdtempSync(join(tmpdir(), 'tryon-upload-check-'));
copyFileSync('lib/uploadCheck.js', join(dir, 'uploadCheck.mjs'));
copyFileSync('lib/clothsy.js', join(dir, 'clothsy.mjs'));
const { detectImageType, uploadOwnedByUser } = await import(pathToFileURL(join(dir, 'uploadCheck.mjs')).href);

const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const gif = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const text = Uint8Array.from([0x3c, 0x68, 0x74, 0x6d, 0x6c]);

const jpegType = detectImageType(jpeg);
const pngType = detectImageType(png);
if (jpegType?.contentType === 'image/jpeg' && jpegType.filename === 'photo.jpg') pass('JPEG bytes accepted as photo.jpg');
else fail('JPEG bytes accepted as photo.jpg');
if (pngType?.contentType === 'image/png' && pngType.filename === 'photo.png') pass('PNG bytes accepted as photo.png');
else fail('PNG bytes accepted as photo.png');
if (detectImageType(gif) === null && detectImageType(text) === null && detectImageType(Uint8Array.from([0xff, 0xd8])) === null) {
  pass('wrong file bytes rejected');
} else {
  fail('wrong file bytes rejected');
}

const now = Date.now();
const owned = {
  image_id: 'img_mine',
  user_id: 'user-a',
  client_id: 'client-a',
  expires_at: new Date(now + 60_000).toISOString(),
};
if (uploadOwnedByUser(owned, 'user-a', 'client-a', now)) pass('own unexpired upload accepted');
else fail('own unexpired upload accepted');
if (!uploadOwnedByUser({ ...owned, user_id: 'user-b' }, 'user-a', 'client-a', now)) pass('another user image id rejected');
else fail('another user image id rejected');
if (!uploadOwnedByUser({ ...owned, client_id: 'client-b' }, 'user-a', 'client-a', now)) pass('another user client rejected');
else fail('another user client rejected');
if (!uploadOwnedByUser({ ...owned, client_id: null }, 'user-a', 'client-a', now)) pass('deleted client upload rejected for create');
else fail('deleted client upload rejected for create');
if (!uploadOwnedByUser({ ...owned, expires_at: new Date(now - 1000).toISOString() }, 'user-a', 'client-a', now)) pass('expired upload rejected');
else fail('expired upload rejected');

process.env.NODE_ENV = process.env.NODE_ENV === 'production' ? 'development' : (process.env.NODE_ENV || 'development');
process.env.CLOTHSY_MOCK = '1';
const clothsy = await import(pathToFileURL(join(dir, 'clothsy.mjs')).href);
const ids = new Set();
for (let i = 0; i < 50; i += 1) {
  const uploaded = await clothsy.uploadImage({ bytes: jpeg, filename: 'original-name.jpg', contentType: 'image/jpeg' });
  ids.add(uploaded.id);
}
if (ids.size === 50 && [...ids].every((id) => /^img_mock_[0-9a-f]{32}$/.test(id))) {
  pass('mock image ids are unique per upload');
} else {
  fail('mock image ids are unique per upload', `unique=${ids.size}`);
}

const ui = readFileSync('components/TryOnSection.js', 'utf8');
const showsServerError = ui.includes('payload.error') && ui.includes('setFormError(err?.message');
const sendsClient = ui.includes("form.append('clientId', clientId)");
if (showsServerError) pass('UI shows the server 429 message');
else fail('UI shows the server 429 message');
if (sendsClient) pass('UI sends clientId with the upload');
else fail('UI sends clientId with the upload');

async function httpChecks() {
  const email = process.env.TRYON_TEST_EMAIL;
  const password = process.env.TRYON_TEST_PASSWORD;
  if (!email || !password) {
    console.log('SKIP: HTTP checks. Set TRYON_TEST_EMAIL and TRYON_TEST_PASSWORD to run them.');
    return;
  }
  const env = loadPublicEnv();
  if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    fail('HTTP checks', 'missing Supabase URL or anon key');
    return;
  }
  const base = (process.env.TRYON_API_BASE || 'http://localhost:3000').replace(/\/$/, '');
  const anon = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const signedIn = await anon.auth.signInWithPassword({ email, password });
  if (signedIn.error || !signedIn.data?.session?.access_token) {
    fail('HTTP sign-in', signedIn.error?.message || 'no session');
    return;
  }
  const token = signedIn.data.session.access_token;
  const userId = signedIn.data.user.id;
  const userClient = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  async function api(path, init) {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` },
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }

  const { data: clients, error: clientErr } = await userClient
    .from('clients')
    .select('id')
    .eq('user_id', userId)
    .limit(1);
  if (clientErr || !clients?.[0]?.id) {
    fail('HTTP own client', clientErr?.message || 'add a client first');
    return;
  }
  const ownClientId = clients[0].id;

  const bad = new FormData();
  bad.append('clientId', ownClientId);
  bad.append('file', new Blob([gif], { type: 'image/jpeg' }), 'holiday.gif');
  const badRes = await api('/api/tryons/upload', { method: 'POST', body: bad });
  if (badRes.status === 400 && badRes.body?.code === 'UNSUPPORTED_IMAGE') pass('HTTP wrong file bytes rejected');
  else fail('HTTP wrong file bytes rejected', `${badRes.status} ${badRes.body?.code || ''}`);

  let otherClientId = '00000000-0000-4000-8000-000000000099';
  if (process.env.TRYON_OTHER_EMAIL && process.env.TRYON_OTHER_PASSWORD) {
    const other = await createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    }).auth.signInWithPassword({
      email: process.env.TRYON_OTHER_EMAIL,
      password: process.env.TRYON_OTHER_PASSWORD,
    });
    if (other.data?.session?.access_token) {
      const otherClient = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
        global: { headers: { Authorization: `Bearer ${other.data.session.access_token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: otherClients } = await otherClient.from('clients').select('id').limit(1);
      if (otherClients?.[0]?.id && otherClients[0].id !== ownClientId) otherClientId = otherClients[0].id;
    }
  }
  const foreign = new FormData();
  foreign.append('clientId', otherClientId);
  foreign.append('file', new Blob([jpeg], { type: 'image/jpeg' }), 'original-name.jpg');
  const foreignRes = await api('/api/tryons/upload', { method: 'POST', body: foreign });
  if (foreignRes.status === 404 && foreignRes.body?.code === 'CLIENT_NOT_FOUND') pass('HTTP another user client rejected');
  else fail('HTTP another user client rejected', `${foreignRes.status} ${foreignRes.body?.code || ''}`);

  const createRes = await api('/api/tryons', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clientId: ownClientId,
      personImageId: 'img_other_user_person',
      garmentImageId: 'img_other_user_garment',
      title: 'Security probe',
      consent: true,
    }),
  });
  if (createRes.status === 400 && createRes.body?.code === 'INVALID_IMAGE_ID') pass('HTTP another user image id rejected');
  else fail('HTTP another user image id rejected', `${createRes.status} ${createRes.body?.code || ''}`);
}

await httpChecks();

const failed = results.filter((item) => !item.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
