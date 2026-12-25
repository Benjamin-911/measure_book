// Shared upload checks. No secrets and no network calls.

export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_BODY_BYTES = MAX_FILE_BYTES + 64 * 1024;

const JPEG_NAME = 'photo.jpg';
const PNG_NAME = 'photo.png';

/**
 * Accept only real JPEG or PNG bytes. The browser's content type is ignored.
 * @param {Buffer | Uint8Array} bytes
 * @returns {{ contentType: 'image/jpeg' | 'image/png', filename: 'photo.jpg' | 'photo.png' } | null}
 */
export function detectImageType(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { contentType: 'image/jpeg', filename: JPEG_NAME };
  }
  if (
    buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { contentType: 'image/png', filename: PNG_NAME };
  }
  return null;
}

/**
 * A create call may use an upload only when this user uploaded it for this
 * client and it has not expired. Another user's row, a null client_id left
 * by a client delete, and a missing image id all fail.
 */
export function uploadOwnedByUser(row, userId, clientId, nowMs = Date.now()) {
  if (!row || row.user_id !== userId || row.client_id !== clientId) return false;
  if (typeof row.image_id !== 'string' || !row.image_id) return false;
  const expires = new Date(row.expires_at).getTime();
  return Number.isFinite(expires) && expires > nowMs;
}
