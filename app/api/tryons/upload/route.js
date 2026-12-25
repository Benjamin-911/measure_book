// POST /api/tryons/upload
// Upload ONE photo (person or garment) to Clothsy POST /images and return its
// temporary image id. The browser calls this twice. The caller must own the
// client. A database trigger limits real uploads per user and globally, so a
// serverless restart cannot reset the count. Mock uploads are recorded but
// do not count.

import {
  requireUser,
  routeError,
  json,
  jsonError,
  ApiError,
  clothsyErrorResponse,
  postgresErrorText,
  UUID_RE,
} from '@/lib/api';
import { createAdminClient } from '@/lib/supabase-admin';
import { uploadImage, isMockMode, ClothsyError } from '@/lib/clothsy';
import { detectImageType, MAX_FILE_BYTES, MAX_BODY_BYTES } from '@/lib/uploadCheck';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 45;

const UPLOAD_LIMIT_MESSAGE = 'This account has uploaded too many photos. Wait a few minutes and try again.';
const UPLOAD_GLOBAL_LIMIT_MESSAGE = 'Too many photos are being uploaded right now. Please try again in a few minutes.';

function declaredBodyTooLarge(request) {
  const raw = request.headers.get('content-length');
  if (raw == null || raw.trim() === '') return false;
  const size = Number(raw);
  return !Number.isFinite(size) || size < 0 || size > MAX_BODY_BYTES;
}

async function readBodyCapped(request, maxBytes) {
  if (!request.body) return { error: 'empty' };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* stream already closing */ }
        return { error: 'too-large' };
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    return { error: 'read' };
  }
  return { bytes: Buffer.concat(chunks, total) };
}

export async function POST(request) {
  try {
    const { user } = await requireUser(request);

    if (declaredBodyTooLarge(request)) {
      return jsonError(413, 'IMAGE_TOO_LARGE', 'That photo is larger than 4 MB.');
    }

    const contentTypeHeader = request.headers.get('content-type') || '';
    if (!contentTypeHeader.toLowerCase().includes('multipart/form-data')) {
      return jsonError(400, 'INVALID_REQUEST', 'Send the photo as multipart form data.');
    }

    const body = await readBodyCapped(request, MAX_BODY_BYTES);
    if (body.error === 'too-large') {
      return jsonError(413, 'IMAGE_TOO_LARGE', 'That photo is larger than 4 MB.');
    }
    if (body.error || !body.bytes?.length) {
      return jsonError(400, 'INVALID_REQUEST', 'Send the photo as multipart form data.');
    }

    let form;
    try {
      form = await new Request(request.url, {
        method: 'POST',
        headers: { 'content-type': contentTypeHeader },
        body: body.bytes,
      }).formData();
    } catch {
      return jsonError(400, 'INVALID_REQUEST', 'Send the photo as multipart form data.');
    }

    const clientId = String(form.get('clientId') ?? '').trim();
    if (!UUID_RE.test(clientId)) {
      return jsonError(400, 'INVALID_REQUEST', 'A valid clientId is required.');
    }

    const admin = createAdminClient();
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

    const file = form.get('file');
    if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
      return jsonError(400, 'INVALID_REQUEST', 'No photo was included.');
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.byteLength === 0) {
      return jsonError(400, 'UNSUPPORTED_IMAGE', 'The photo is empty.');
    }
    if (bytes.byteLength > MAX_FILE_BYTES) {
      return jsonError(413, 'IMAGE_TOO_LARGE', 'That photo is larger than 4 MB.');
    }

    const detected = detectImageType(bytes);
    if (!detected) {
      return jsonError(400, 'UNSUPPORTED_IMAGE', 'Photos must be JPEG or PNG.');
    }

    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const { data: reserved, error: insertErr } = await admin
      .from('tryon_uploads')
      .insert({
        user_id: user.id,
        client_id: client.id,
        is_mock: isMockMode(),
        expires_at: expiresAt,
      })
      .select('id, user_id')
      .single();

    if (insertErr || !reserved || reserved.user_id !== user.id) {
      const message = postgresErrorText(insertErr);
      if (message.includes('UPLOAD_LIMIT_REACHED')) {
        throw new ApiError(429, 'UPLOAD_LIMIT_REACHED', UPLOAD_LIMIT_MESSAGE);
      }
      if (message.includes('UPLOAD_GLOBAL_LIMIT_REACHED')) {
        throw new ApiError(429, 'UPLOAD_GLOBAL_LIMIT_REACHED', UPLOAD_GLOBAL_LIMIT_MESSAGE);
      }
      throw new Error(`upload insert failed: ${message || 'no row returned'}`);
    }

    let result;
    try {
      result = await uploadImage({
        bytes,
        filename: detected.filename,
        contentType: detected.contentType,
      });
    } catch (err) {
      if (err instanceof ClothsyError) {
        const mapped = clothsyErrorResponse(err);
        if (mapped.status >= 500) {
          console.error(`[api/tryons/upload] Clothsy error: ${err.code} (upstream status ${err.status})`);
        }
        return jsonError(mapped.status, mapped.body.code, mapped.body.error);
      }
      throw err;
    }

    const storedExpiry = typeof result.expiresAt === 'string' && result.expiresAt
      ? result.expiresAt
      : expiresAt;
    const { error: updateErr } = await admin
      .from('tryon_uploads')
      .update({ image_id: result.id, expires_at: storedExpiry })
      .eq('id', reserved.id)
      .eq('user_id', user.id);
    if (updateErr) {
      console.error(`[api/tryons/upload] could not store image id for row ${reserved.id}: ${updateErr.message}`);
      throw new ApiError(503, 'TRYON_UNAVAILABLE', 'The preview service is busy right now. Please try again in a moment.');
    }

    return json(
      {
        imageId: result.id,
        expiresAt: storedExpiry,
        mock: Boolean(result.mock),
      },
      201
    );
  } catch (err) {
    if (err instanceof ClothsyError) {
      const mapped = clothsyErrorResponse(err);
      if (mapped.status >= 500) {
        console.error(`[api/tryons/upload] Clothsy error: ${err.code} (upstream status ${err.status})`);
      }
      return jsonError(mapped.status, mapped.body.code, mapped.body.error);
    }
    return routeError('api/tryons/upload', err);
  }
}
