// Server-only adapter for the Clothsy AI virtual try-on API.
//
// Never import this file from a client component: it reads CLOTHSY_API_KEY.
// All network calls to Clothsy happen here so route handlers stay small.
//
// Mock mode is active only when BOTH are true:
//   CLOTHSY_MOCK=1  and  NODE_ENV !== 'production'
// Production builds (next build / next start / Vercel) always ignore
// CLOTHSY_MOCK, even if it is set in the environment.

import { randomUUID } from 'node:crypto';

const API_BASE = 'https://api.clothsyai.fabricvton.com/api/v1';

const UPLOAD_TIMEOUT_MS = 15000;
const CREATE_TIMEOUT_MS = 12000;
const GET_TIMEOUT_MS = 10000;
const DOWNLOAD_TIMEOUT_MS = 20000;

const UPLOAD_ATTEMPTS = 2;
const CREATE_ATTEMPTS = 3;

// Backoff between retries of retryable errors (seconds: 1, 2, 4 per docs).
const BACKOFF_MS = [1000, 2000, 4000];
// If Clothsy asks us to wait longer than this, don't hold the request open;
// surface RATE_LIMITED with retryAfterMs so the caller can tell the user.
const MAX_RETRY_WAIT_MS = 5000;

const MOCK_DEFAULT_DELAY_MS = 4000;
const MOCK_RESULT_URL = 'mock://result';

export class ClothsyError extends Error {
  constructor(code, message, { status = 502, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'ClothsyError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * True only in local development with CLOTHSY_MOCK=1.
 * Production builds always ignore the flag.
 */
export function isMockMode() {
  return process.env.CLOTHSY_MOCK === '1' && process.env.NODE_ENV !== 'production';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getApiKey() {
  const key = (process.env.CLOTHSY_API_KEY || '').trim();
  if (!key) {
    throw new ClothsyError('TRYON_NOT_CONFIGURED', 'CLOTHSY_API_KEY is not set on the server.', { status: 503 });
  }
  return key;
}

function fallbackCode(status) {
  switch (status) {
    case 401:
      return 'INVALID_API_KEY';
    case 402:
      return 'INSUFFICIENT_CREDITS';
    case 404:
      return 'NOT_FOUND';
    case 413:
      return 'IMAGE_TOO_LARGE';
    case 429:
      return 'RATE_LIMITED';
    default:
      return `HTTP_${status}`;
  }
}

async function readErrorResponse(res) {
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  const code = typeof payload?.code === 'string' && payload.code ? payload.code : fallbackCode(res.status);
  const message = typeof payload?.error === 'string' && payload.error
    ? payload.error
    : `Clothsy request failed with status ${res.status}`;

  let retryAfterMs = null;
  const header = res.headers.get('retry-after');
  if (header != null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) retryAfterMs = Math.round(seconds * 1000);
  }

  return { code, message, status: res.status, retryAfterMs };
}

function toClothsyError(info) {
  return new ClothsyError(info.code, info.message, {
    status: info.status,
    retryAfterMs: info.retryAfterMs ?? null,
  });
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

/**
 * fetch with timeout + bounded retries for 429/5xx/network errors.
 * The caller must pass the same Idempotency-Key on retries for POST /tryons.
 */
async function fetchWithRetry(url, init, { label, timeoutMs, attempts }) {
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      lastError = new ClothsyError('TRYON_UNAVAILABLE', `Could not reach the try-on service (${label}).`);
      if (attempt < attempts) {
        await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]);
        continue;
      }
      throw lastError;
    }

    if (res.ok) return res;

    const info = await readErrorResponse(res);
    if (!isRetryableStatus(info.status)) throw toClothsyError(info);

    if (attempt < attempts) {
      const waitMs = info.retryAfterMs ?? BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)];
      if (info.retryAfterMs != null && info.retryAfterMs > MAX_RETRY_WAIT_MS) {
        throw toClothsyError(info);
      }
      await sleep(Math.min(waitMs, MAX_RETRY_WAIT_MS));
      continue;
    }

    throw toClothsyError(info);
  }

  throw lastError || new ClothsyError('TRYON_UNAVAILABLE', `Could not reach the try-on service (${label}).`);
}

function mockDelayMs() {
  const raw = Number(process.env.CLOTHSY_MOCK_DELAY_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : MOCK_DEFAULT_DELAY_MS;
}

function mockUploadId() {
  // Full UUID per call. tryon_uploads.image_id is unique, so a repeated mock
  // upload must not reuse an id.
  return `img_mock_${randomUUID().replace(/-/g, '')}`;
}

function mockTryonId() {
  // The creation timestamp is embedded so getTryon can simulate a pending period.
  return `mock_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

/**
 * Upload one image (person or garment) to Clothsy. Free; id lasts 24 hours.
 * @param {{ bytes: Buffer | Uint8Array, filename?: string, contentType?: string }} input
 * @returns {Promise<{ id: string, expiresAt: string | null, mock: boolean }>}
 */
export async function uploadImage({ bytes, filename = 'image.jpg', contentType = 'image/jpeg' }) {
  if (isMockMode()) {
    return {
      id: mockUploadId(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      mock: true,
    };
  }

  const key = getApiKey();
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: contentType }), filename);

  const res = await fetchWithRetry(
    `${API_BASE}/images`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
    },
    { label: 'upload', timeoutMs: UPLOAD_TIMEOUT_MS, attempts: UPLOAD_ATTEMPTS }
  );

  let data;
  try {
    data = await res.json();
  } catch {
    throw new ClothsyError('TRYON_UNAVAILABLE', 'Unexpected response from the try-on service (upload).');
  }

  if (!data || typeof data.id !== 'string' || !data.id) {
    throw new ClothsyError('TRYON_UNAVAILABLE', 'Unexpected response from the try-on service (upload).');
  }

  return { id: data.id, expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : null, mock: false };
}

/**
 * Start a try-on. The caller passes the DB row id as idempotencyKey so
 * retries can never start (or charge for) a second try-on.
 * @param {{ personImageId: string, garmentImageId: string, title: string, idempotencyKey: string }} input
 * @returns {Promise<{ id: string, status: string, mock: boolean }>}
 */
export async function createTryon({ personImageId, garmentImageId, title, idempotencyKey }) {
  if (isMockMode()) {
    return { id: mockTryonId(), status: 'pending', mock: true };
  }

  const key = getApiKey();
  const res = await fetchWithRetry(
    `${API_BASE}/tryons`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        personImageId,
        garmentImageId,
        title,
        consent: true,
      }),
    },
    { label: 'create try-on', timeoutMs: CREATE_TIMEOUT_MS, attempts: CREATE_ATTEMPTS }
  );

  let data;
  try {
    data = await res.json();
  } catch {
    throw new ClothsyError('TRYON_UNAVAILABLE', 'Unexpected response from the try-on service (create).');
  }

  if (!data || typeof data.id !== 'string' || !data.id) {
    throw new ClothsyError('TRYON_UNAVAILABLE', 'Unexpected response from the try-on service (create).');
  }

  return { id: data.id, status: typeof data.status === 'string' ? data.status : 'pending', mock: false };
}

/**
 * Check a try-on's status. Single attempt: the browser polls again shortly,
 * and the route leaves the row pending on transient failures.
 * @param {string} id Clothsy try-on id
 * @returns {Promise<{ status: 'pending' | 'success' | 'failed', resultUrl?: string, message?: string, mock: boolean }>}
 */
export async function getTryon(id) {
  if (isMockMode()) {
    const match = /^mock_([0-9a-z]+)_/.exec(String(id || ''));
    const startedAt = match ? parseInt(match[1], 36) : 0;
    if (!Number.isFinite(startedAt) || startedAt <= 0) {
      return { status: 'failed', message: 'Unknown mock try-on.', mock: true };
    }
    if (Date.now() - startedAt < mockDelayMs()) {
      return { status: 'pending', mock: true };
    }
    if (process.env.CLOTHSY_MOCK_FAIL === '1') {
      return { status: 'failed', message: 'Mock try-on failed (CLOTHSY_MOCK_FAIL=1).', mock: true };
    }
    return { status: 'success', resultUrl: MOCK_RESULT_URL, mock: true };
  }

  const key = getApiKey();
  let res;
  try {
    res = await fetch(`${API_BASE}/tryons/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(GET_TIMEOUT_MS),
      cache: 'no-store',
    });
  } catch {
    throw new ClothsyError('TRYON_UNAVAILABLE', 'Could not reach the try-on service (status).');
  }

  if (!res.ok) {
    throw toClothsyError(await readErrorResponse(res));
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new ClothsyError('TRYON_UNAVAILABLE', 'Unexpected response from the try-on service (status).');
  }

  if (data?.status === 'success' && typeof data.resultUrl === 'string' && data.resultUrl) {
    return { status: 'success', resultUrl: data.resultUrl, mock: false };
  }
  if (data?.status === 'failed') {
    return {
      status: 'failed',
      message: typeof data.message === 'string' ? data.message : '',
      mock: false,
    };
  }
  return { status: 'pending', mock: false };
}

/**
 * Download the finished result bytes exactly as served, so the embedded AI
 * label (XMP metadata) survives. Never re-encode the bytes.
 * @param {string} resultUrl
 * @returns {Promise<{ bytes: Buffer, contentType: string }>}
 */
export async function downloadResult(resultUrl) {
  if (typeof resultUrl === 'string' && resultUrl === MOCK_RESULT_URL) {
    if (!isMockMode()) {
      throw new ClothsyError('RESULT_DOWNLOAD_FAILED', 'Mock result requested outside mock mode.');
    }
    return { bytes: Buffer.from(MOCK_RESULT_PNG_BASE64, 'base64'), contentType: 'image/png' };
  }

  let res;
  try {
    res = await fetch(resultUrl, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch {
    throw new ClothsyError('RESULT_DOWNLOAD_FAILED', 'Could not download the finished preview.');
  }

  if (!res.ok) {
    throw new ClothsyError('RESULT_DOWNLOAD_FAILED', `Result download failed with status ${res.status}.`, {
      status: res.status,
    });
  }

  const headerType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const contentType = ['image/jpeg', 'image/png', 'image/webp'].includes(headerType)
    ? headerType
    : 'image/jpeg';

  let bytes;
  try {
    bytes = Buffer.from(await res.arrayBuffer());
  } catch {
    throw new ClothsyError('RESULT_DOWNLOAD_FAILED', 'Could not read the finished preview.');
  }
  if (!bytes.length) {
    throw new ClothsyError('RESULT_DOWNLOAD_FAILED', 'The finished preview was empty.');
  }

  return { bytes, contentType };
}

// ---------------------------------------------------------------------------
// Mock placeholder result (a 480x600 PNG saying "Mock preview").
// Only ever returned by downloadResult when mock mode produced it.
// ---------------------------------------------------------------------------
const MOCK_RESULT_PNG_BASE64 = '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';
