// GET  /api/tryons?clientId=<uuid>  -> list the client's previews (fresh signed URLs)
// POST /api/tryons                  -> start a try-on for the logged-in user's client
//
// Both routes authenticate with the caller's Supabase access token and run as
// that user, so RLS decides what they can see and change.

import {
  requireUser,
  routeError,
  json,
  jsonError,
  ApiError,
  clothsyErrorResponse,
  serializeTryon,
  signedUrlsByPath,
  postgresErrorText,
  UUID_RE,
} from '@/lib/api';
import { createAdminClient } from '@/lib/supabase-admin';
import { createTryon, isMockMode, ClothsyError } from '@/lib/clothsy';
import { uploadOwnedByUser } from '@/lib/uploadCheck';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

// ---------------------------------------------------------------------------
// GET: list saved previews for one client (also how the UI finds pending rows
// to resume polling after a reload).
// ---------------------------------------------------------------------------
export async function GET(request) {
  try {
    const { supabase } = await requireUser(request);

    const clientId = (new URL(request.url).searchParams.get('clientId') || '').trim();
    if (!UUID_RE.test(clientId)) {
      return jsonError(400, 'INVALID_REQUEST', 'A valid clientId is required.');
    }

    // RLS makes another user's client invisible here.
    const { data: client, error: clientErr } = await supabase
      .from('clients')
      .select('id')
      .eq('id', clientId)
      .maybeSingle();
    if (clientErr) throw new Error(`client lookup failed: ${clientErr.message}`);
    if (!client) return jsonError(404, 'CLIENT_NOT_FOUND', 'Client not found.');

    const { data: rows, error: listErr } = await supabase
      .from('tryons')
      .select('*')
      .eq('client_id', clientId)
      .order('created_at', { ascending: false });
    if (listErr) throw new Error(`preview lookup failed: ${listErr.message}`);

    const safeRows = rows || [];
    const urlByPath = await signedUrlsByPath(supabase, safeRows);
    const tryons = safeRows.map((row) =>
      serializeTryon(row, row.result_path ? urlByPath.get(row.result_path) || null : null)
    );

    return json({ tryons, mock: isMockMode() });
  } catch (err) {
    return routeError('api/tryons GET', err);
  }
}

// ---------------------------------------------------------------------------
// POST: create a try-on row, then ask Clothsy to start it.
// The row id is sent as the Idempotency-Key so retries can never start (or
// charge for) a second try-on.
// ---------------------------------------------------------------------------
export async function POST(request) {
  try {
    const { user } = await requireUser(request);
    const admin = createAdminClient();

    let body;
    try {
      body = await request.json();
    } catch {
      throw new ApiError(400, 'INVALID_REQUEST', 'Invalid JSON body.');
    }

    const clientId = String(body?.clientId ?? '').trim();
    const personImageId = String(body?.personImageId ?? '').trim();
    const garmentImageId = String(body?.garmentImageId ?? '').trim();
    const title = String(body?.title ?? '').trim().replace(/\s+/g, ' ');
    const consent = body?.consent === true;

    if (!UUID_RE.test(clientId)) {
      throw new ApiError(400, 'INVALID_REQUEST', 'A valid clientId is required.');
    }
    if (!personImageId || personImageId.length > 1000) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'The person photo is missing. Please choose it again.');
    }
    if (!garmentImageId || garmentImageId.length > 1000) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'The garment photo is missing. Please choose it again.');
    }
    if (title.length < 1 || title.length > 120) {
      throw new ApiError(400, 'INVALID_REQUEST', 'Add a garment name (1 to 120 characters).');
    }
    if (!consent) {
      throw new ApiError(400, 'CONSENT_REQUIRED', 'Confirm the person in the photo is an adult who agreed to this preview.');
    }

    // Service role bypasses RLS, so ownership is checked here. Another user's
    // client id returns the same 404 as a missing client.
    const { data: client, error: clientErr } = await admin
      .from('clients')
      .select('id, user_id')
      .eq('id', clientId)
      .eq('user_id', user.id)
      .maybeSingle();
    if (clientErr) throw new Error(`client lookup failed: ${clientErr.message}`);
    if (!client || client.user_id !== user.id) {
      throw new ApiError(404, 'CLIENT_NOT_FOUND', 'Client not found.');
    }
    if (personImageId === garmentImageId) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'An uploaded photo has expired. Please choose the photos again.');
    }

    const { data: uploads, error: uploadErr } = await admin
      .from('tryon_uploads')
      .select('image_id, user_id, client_id, expires_at')
      .eq('user_id', user.id)
      .in('image_id', [personImageId, garmentImageId]);
    if (uploadErr) throw new Error(`upload lookup failed: ${uploadErr.message}`);

    const ownedIds = new Set(
      (uploads || [])
        .filter((row) => uploadOwnedByUser(row, user.id, client.id))
        .map((row) => row.image_id)
    );
    if (!ownedIds.has(personImageId) || !ownedIds.has(garmentImageId)) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'An uploaded photo has expired. Please choose the photos again.');
    }

    // Insert first. The database enforces the per-account limit (15) and the
    // all-accounts limit (70) in a BEFORE INSERT trigger, counting every
    // non-mock row regardless of status. The trigger counts by NEW.user_id,
    // not auth.uid(), so it still applies to this service-role insert.
    // is_mock is set only here, from the server env. The request body cannot set it.
    // The row id becomes the Idempotency-Key.
    const { data: inserted, error: insertErr } = await admin
      .from('tryons')
      .insert({
        user_id: user.id,
        client_id: client.id,
        title,
        status: 'pending',
        is_mock: isMockMode(),
      })
      .select()
      .single();

    if (insertErr || !inserted || inserted.user_id !== user.id) {
      const message = postgresErrorText(insertErr);
      if (message.includes('TRYON_LIMIT_REACHED')) {
        throw new ApiError(429, 'TRYON_LIMIT_REACHED', 'This account has reached its preview limit.');
      }
      if (message.includes('TRYON_GLOBAL_LIMIT_REACHED')) {
        throw new ApiError(429, 'TRYON_GLOBAL_LIMIT_REACHED', 'All preview slots are currently in use. Please try again later.');
      }
      throw new Error(`preview insert failed: ${message || 'no row returned'}`);
    }

    const rowId = inserted.id;

    let created;
    try {
      created = await createTryon({
        personImageId,
        garmentImageId,
        title,
        idempotencyKey: rowId,
      });
    } catch (err) {
      // The create call failed for certain: mark the row failed so it is never
      // left pending. Any failure to mark it leaves a pending row with no
      // clothsy_id, which the poll route fails after its staleness window.
      const mapped = clothsyErrorResponse(err);
      if (err instanceof ClothsyError) {
        console.error(`[api/tryons POST] create failed: ${err.code} (upstream status ${err.status})`);
      } else {
        console.error(`[api/tryons POST] create failed unexpectedly: ${err?.message || String(err)}`);
      }

      const { error: failErr } = await admin
        .from('tryons')
        .update({
          status: 'failed',
          error_code: mapped.body.code,
          error_message: mapped.body.error,
          updated_at: new Date().toISOString(),
        })
        .eq('id', rowId)
        .eq('user_id', user.id);
      if (failErr) {
        console.error(`[api/tryons POST] could not mark row ${rowId} failed: ${failErr.message}`);
      }

      return jsonError(mapped.status, mapped.body.code, mapped.body.error);
    }

    const nowIso = new Date().toISOString();
    const { data: updated, error: updateErr } = await admin
      .from('tryons')
      .update({
        clothsy_id: created.id,
        started_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', rowId)
      .eq('user_id', user.id)
      .select()
      .single();

    if (updateErr || !updated || updated.user_id !== user.id) {
      throw new Error(`could not record Clothsy id for row ${rowId}: ${postgresErrorText(updateErr) || 'no row returned'}`);
    }

    return json(
      {
        tryon: serializeTryon(updated, null),
        mock: isMockMode(),
      },
      202
    );
  } catch (err) {
    return routeError('api/tryons POST', err);
  }
}
