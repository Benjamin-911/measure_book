// GET /api/tryons/[id]
// Poll one preview. While the row is pending this asks Clothsy for its status
// once. On success it downloads the finished image byte-for-byte, stores it in
// the private bucket (so it survives Clothsy's 24-hour URL expiry), records
// duration_ms, and returns a fresh signed URL.
//
// Failure policy:
//  - real "failed" from Clothsy            -> row marked failed
//  - Clothsy 404 for the try-on id         -> row marked failed
//  - pending row with no clothsy_id > 2min -> row marked failed (create died)
//  - transient errors / download hiccup    -> row stays pending; next poll retries

import {
  requireUser,
  routeError,
  json,
  ApiError,
  serializeTryon,
  sanitizeMessage,
  signedUrlFor,
  TRYON_BUCKET,
  UUID_RE,
} from '@/lib/api';
import { getTryon, downloadResult, ClothsyError } from '@/lib/clothsy';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

const STALE_PENDING_MS = 2 * 60 * 1000;
const RESULT_EXPIRY_MS = 24 * 60 * 60 * 1000;

// Clothsy error codes that mean "try again shortly", not "this preview is dead".
const TRANSIENT_GET_CODES = new Set([
  'RATE_LIMITED',
  'TRYON_UNAVAILABLE',
  'INTERNAL_ERROR',
  'START_FAILED',
  'UNAVAILABLE',
]);

export async function GET(request, { params }) {
  try {
    return await handleGet(request, params);
  } catch (err) {
    return routeError('api/tryons/[id]', err);
  }
}

async function handleGet(request, params) {
  const { supabase } = await requireUser(request);

  const resolved = await params;
  const id = String(resolved?.id ?? '').trim();
  if (!UUID_RE.test(id)) {
    throw new ApiError(404, 'TRYON_NOT_FOUND', 'Preview not found.');
  }

  // RLS restricts this to the owner's rows.
  const { data: row, error: fetchErr } = await supabase
    .from('tryons')
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (fetchErr) throw new Error(`preview lookup failed: ${fetchErr.message}`);
  if (!row) throw new ApiError(404, 'TRYON_NOT_FOUND', 'Preview not found.');

  // Already finished: just return it with a fresh signed URL.
  if (row.status === 'success' || row.status === 'failed') {
    return respondWithRow(supabase, row);
  }

  // Pending but no Clothsy id was ever recorded (create died mid-flight).
  if (!row.clothsy_id) {
    const age = Date.now() - new Date(row.created_at).getTime();
    if (age > STALE_PENDING_MS) {
      const failed = await finishRow(supabase, row, {
        status: 'failed',
        error_code: 'TRYON_UNAVAILABLE',
        error_message: 'The preview did not start. Please try again.',
      });
      return respondWithRow(supabase, failed || (await reloadRow(supabase, row.id)) || row);
    }
    return respondWithRow(supabase, row);
  }

  // Ask Clothsy once.
  let remote;
  try {
    remote = await getTryon(row.clothsy_id);
  } catch (err) {
    if (err instanceof ClothsyError) {
      if (err.code === 'NOT_FOUND') {
        const failed = await finishRow(supabase, row, {
          status: 'failed',
          error_code: 'TRYON_UNAVAILABLE',
          error_message: 'This preview is no longer available at the try-on service. Please try again.',
        });
        return respondWithRow(supabase, failed || (await reloadRow(supabase, row.id)) || row);
      }
      if (err.code === 'TRYON_NOT_CONFIGURED' || err.code === 'INVALID_API_KEY') {
        throw err; // becomes 503 TRYON_NOT_CONFIGURED; row stays pending
      }
      if (TRANSIENT_GET_CODES.has(err.code)) {
        // Leave it pending; the browser will poll again shortly.
        return json(
          {
            tryon: serializeTryon(row, null),
            mock: Boolean(row.is_mock),
            retryAfterMs: err.retryAfterMs ?? null,
          },
          200
        );
      }
      console.error(`[api/tryons/[id]] getTryon failed for row ${row.id}: ${err.code}`);
    } else {
      console.error(`[api/tryons/[id]] getTryon failed for row ${row.id}: ${err?.message || String(err)}`);
    }
    return respondWithRow(supabase, row);
  }

  if (remote.status === 'pending') {
    return respondWithRow(supabase, row);
  }

  if (remote.status === 'failed') {
    const failed = await finishRow(supabase, row, {
      status: 'failed',
      error_code: 'TRYON_FAILED',
      error_message: sanitizeMessage(remote.message) || 'The preview could not be created. Please try again.',
    });
    return respondWithRow(supabase, failed || (await reloadRow(supabase, row.id)) || row);
  }

  // remote.status === 'success': download the exact bytes, then store them.
  const resultPath = `${row.user_id}/${row.client_id}/${row.id}`;
  const startedAtMs = new Date(row.started_at || row.created_at).getTime();
  const rowAgeMs = Date.now() - startedAtMs;

  let downloaded;
  try {
    downloaded = await downloadResult(remote.resultUrl);
  } catch (err) {
    console.error(`[api/tryons/[id]] result download failed for row ${row.id}: ${err?.code || err?.message || String(err)}`);
    if (rowAgeMs > RESULT_EXPIRY_MS) {
      // The 24-hour result link is gone; this row can never complete.
      const failed = await finishRow(supabase, row, {
        status: 'failed',
        error_code: 'TRYON_UNAVAILABLE',
        error_message: 'The preview took too long and is no longer available. Please try again.',
      });
      return respondWithRow(supabase, failed || (await reloadRow(supabase, row.id)) || row);
    }
    // Transient download problem: leave pending and try again on the next poll.
    return respondWithRow(supabase, row);
  }

  const { error: uploadErr } = await supabase.storage
    .from(TRYON_BUCKET)
    .upload(resultPath, downloaded.bytes, {
      contentType: downloaded.contentType,
      upsert: true,
      cacheControl: '3600',
    });

  if (uploadErr) {
    console.error(`[api/tryons/[id]] storage upload failed for row ${row.id}: ${uploadErr.message}`);
    return respondWithRow(supabase, row); // stays pending; next poll retries
  }

  const durationMs = Math.max(0, Math.round(Date.now() - startedAtMs));
  const finished = await finishRow(supabase, row, {
    status: 'success',
    result_path: resultPath,
    duration_ms: durationMs,
  });

  // finished is null only if the finish update failed unexpectedly; re-read the
  // row so a concurrent poll that finished it first still returns the result.
  const finalRow = finished || (await reloadRow(supabase, row.id)) || row;
  return respondWithRow(supabase, finalRow);
}

async function reloadRow(supabase, id) {
  const { data, error } = await supabase.from('tryons').select('*').eq('id', id).maybeSingle();
  if (error) {
    console.error(`[api/tryons/[id]] reload failed for row ${id}: ${error.message}`);
    return null;
  }
  return data || null;
}

async function respondWithRow(supabase, row, extra = {}) {
  const resultUrl = row.status === 'success' ? await signedUrlFor(supabase, row) : null;
  return json(
    {
      tryon: serializeTryon(row, resultUrl),
      mock: Boolean(row.is_mock),
      ...extra,
    },
    200
  );
}

/**
 * Update a pending row. The DB trigger rejects updates to finished rows, so a
 * concurrent poll that lost the race gets TRYON_ALREADY_FINISHED and reloads
 * the finished row instead.
 */
async function finishRow(supabase, row, patch) {
  const { data, error } = await supabase
    .from('tryons')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', row.id)
    .select()
    .maybeSingle();

  if (!error && data) return data;

  const message = String(error?.message || '');
  if (message.includes('TRYON_ALREADY_FINISHED')) {
    return reloadRow(supabase, row.id);
  }

  console.error(`[api/tryons/[id]] could not update row ${row.id}: ${message || 'no row returned'}`);
  return null;
}
