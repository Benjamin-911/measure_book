// Server-only helpers shared by the /api/tryons route handlers.
//
// Auth model: the browser sends its Supabase access token in
// `Authorization: Bearer <token>`. Each request builds a Supabase client
// with the public anon key plus that token, so every query and storage call
// runs as the logged-in user and RLS enforces ownership. There is no
// service-role key anywhere.

import { createClient } from '@supabase/supabase-js';
import { ClothsyError } from './clothsy';

export const TRYON_BUCKET = 'tryon-results';
export const SIGNED_URL_TTL_SECONDS = 60 * 60; // 1 hour; refreshed on every read
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function jsonError(status, code, message) {
  return Response.json({ error: message, code }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** Join the fields PostgREST may put a trigger exception into. Never log this with secrets. */
export function postgresErrorText(error) {
  return [error?.message, error?.details, error?.hint].filter((part) => typeof part === 'string' && part).join(' ');
}

/**
 * Verify the bearer token with Supabase Auth and return an RLS-scoped client
 * plus the authenticated user. Throws ApiError(401) when missing/invalid.
 */
export async function requireUser(request) {
  const header = request.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match ? match[1].trim() : '';
  if (!token) throw new ApiError(401, 'UNAUTHORIZED', 'Please log in again.');

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new ApiError(500, 'SERVER_MISCONFIGURED', 'Server is missing Supabase configuration.');
  }

  const supabase = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  let data;
  let error;
  try {
    ({ data, error } = await supabase.auth.getUser(token));
  } catch {
    throw new ApiError(503, 'TRYON_UNAVAILABLE', 'Could not verify your session right now. Please try again.');
  }

  if (error || !data?.user) {
    if (error && (error.name === 'AuthRetryableFetchError' || error.status === 0)) {
      throw new ApiError(503, 'TRYON_UNAVAILABLE', 'Could not verify your session right now. Please try again.');
    }
    throw new ApiError(401, 'UNAUTHORIZED', 'Your session has expired. Please log in again.');
  }

  return { supabase, user: data.user };
}

// ---------------------------------------------------------------------------
// Clothsy error -> public API error
// Public codes: PERSON_PHOTO_REJECTED, GARMENT_REJECTED, IMAGE_REJECTED,
// UNSUPPORTED_IMAGE, IMAGE_TOO_LARGE, INVALID_IMAGE_ID, CONSENT_REQUIRED,
// INSUFFICIENT_CREDITS, RATE_LIMITED, NOT_FOUND, TRYON_UNAVAILABLE,
// TRYON_NOT_CONFIGURED.
// ---------------------------------------------------------------------------
const CLOTHSY_PUBLIC = {
  PERSON_PHOTO_REJECTED: [
    422,
    "That person photo can't be used. Use one clear, full-length photo of one adult facing the camera.",
  ],
  GARMENT_REJECTED: [
    422,
    "That garment photo can't be used. Use one garment, laid flat or on a plain background.",
  ],
  IMAGE_REJECTED: [422, "One of the photos can't be used. Try a different, clearer photo."],
  UNSUPPORTED_IMAGE: [400, 'Photos must be JPEG or PNG.'],
  IMAGE_TOO_LARGE: [413, 'That photo is too large even after resizing. Try a smaller image.'],
  INVALID_IMAGE_ID: [400, 'An uploaded photo has expired. Please choose the photos again.'],
  CONSENT_REQUIRED: [400, 'Confirm the person in the photo is an adult who agreed to this preview.'],
  INSUFFICIENT_CREDITS: [402, 'Previews are temporarily unavailable. Please let the team know.'],
  RATE_LIMITED: [429, 'Too many requests right now. Wait a few seconds and try again.'],
  NOT_FOUND: [404, 'This preview is no longer available at the try-on service.'],
  TRYON_NOT_CONFIGURED: [503, 'Previews are not set up on this server yet.'],
  TRYON_UNAVAILABLE: [503, 'The preview service is busy right now. Please try again in a moment.'],
};

const TRANSIENT_CLOTHSY_CODES = new Set([
  'START_FAILED',
  'INTERNAL_ERROR',
  'UNAVAILABLE',
  'TRYON_UNAVAILABLE',
]);

/**
 * Convert a ClothsyError (or anything error-shaped) into the public status,
 * code and friendly message the browser sees. Server-side details such as
 * INVALID_API_KEY and unknown HTTP failures are never echoed to the browser.
 */
export function clothsyErrorResponse(err) {
  const raw = typeof err?.code === 'string' ? err.code : 'TRYON_UNAVAILABLE';
  const retryAfterMs = typeof err?.retryAfterMs === 'number' ? err.retryAfterMs : null;

  if (raw === 'INVALID_API_KEY' || raw === 'TRYON_NOT_CONFIGURED') {
    return {
      status: 503,
      body: { code: 'TRYON_NOT_CONFIGURED', error: CLOTHSY_PUBLIC.TRYON_NOT_CONFIGURED[1] },
      retryAfterMs: null,
    };
  }

  let publicCode = raw;
  if (TRANSIENT_CLOTHSY_CODES.has(raw) || raw.startsWith('HTTP_') || !CLOTHSY_PUBLIC[raw]) {
    publicCode = 'TRYON_UNAVAILABLE';
  }

  const [status, message] = CLOTHSY_PUBLIC[publicCode];
  return { status, body: { code: publicCode, error: message }, retryAfterMs };
}

/**
 * Turn any thrown error inside a route handler into a JSON response.
 * Logs only codes/messages server-side; never tokens, keys or image bytes.
 */
export function routeError(scope, err) {
  if (err instanceof ApiError) {
    return jsonError(err.status, err.code, err.message);
  }
  if (err instanceof ClothsyError) {
    const mapped = clothsyErrorResponse(err);
    if (mapped.status >= 500) {
      console.error(`[${scope}] Clothsy error: ${err.code} (upstream status ${err.status})`);
    }
    return jsonError(mapped.status, mapped.body.code, mapped.body.error);
  }
  console.error(`[${scope}] unexpected error: ${err?.message || String(err)}`);
  return jsonError(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
}

// ---------------------------------------------------------------------------
// Try-on row serialization + signed URLs
// ---------------------------------------------------------------------------

/** Shape returned to the browser. Internal columns stay server-side. */
export function serializeTryon(row, resultUrl = null) {
  return {
    id: row.id,
    clientId: row.client_id,
    title: row.title,
    status: row.status,
    resultUrl: row.status === 'success' ? resultUrl : null,
    durationMs: typeof row.duration_ms === 'number' ? row.duration_ms : null,
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mock: Boolean(row.is_mock),
  };
}

/** Trim and cap a message we store in error_message and show to the user. */
export function sanitizeMessage(value, maxLength = 200) {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

/** Fresh signed URL for a finished row, or null if it isn't available. */
export async function signedUrlFor(supabase, row) {
  if (row.status !== 'success' || !row.result_path) return null;
  const { data, error } = await supabase.storage
    .from(TRYON_BUCKET)
    .createSignedUrl(row.result_path, SIGNED_URL_TTL_SECONDS);
  if (error || !data?.signedUrl) {
    console.error(`[tryons] could not sign result for row ${row.id}: ${error?.message || 'no signedUrl'}`);
    return null;
  }
  return data.signedUrl;
}

/** Batch version for list responses: Map(result_path -> signedUrl). */
export async function signedUrlsByPath(supabase, rows) {
  const paths = [
    ...new Set(
      rows
        .filter((row) => row.status === 'success' && row.result_path)
        .map((row) => row.result_path)
    ),
  ];
  const map = new Map();
  if (paths.length === 0) return map;

  const { data, error } = await supabase.storage
    .from(TRYON_BUCKET)
    .createSignedUrls(paths, SIGNED_URL_TTL_SECONDS);
  if (error) {
    console.error(`[tryons] could not sign results: ${error.message}`);
    return map;
  }
  for (const item of data || []) {
    if (item?.path && item?.signedUrl) map.set(item.path, item.signedUrl);
  }
  return map;
}
