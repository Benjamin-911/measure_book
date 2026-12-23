// POST /api/tryons/upload
// Upload ONE photo (person or garment) to Clothsy POST /images and return its
// temporary image id. The browser calls this twice (once per photo) so each
// image travels in its own request. Auth required; nothing is stored in our DB.

import {
  requireUser,
  routeError,
  json,
  jsonError,
  clothsyErrorResponse,
} from '@/lib/api';
import { uploadImage, ClothsyError } from '@/lib/clothsy';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 45;

const MAX_BYTES = 4 * 1024 * 1024;
const ALLOWED_TYPES = ['image/jpeg', 'image/png'];

export async function POST(request) {
  try {
    await requireUser(request);

    let form;
    try {
      form = await request.formData();
    } catch {
      return jsonError(400, 'INVALID_REQUEST', 'Send the photo as multipart form data.');
    }

    const file = form.get('file');
    if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
      return jsonError(400, 'INVALID_REQUEST', 'No photo was included.');
    }

    const contentType = String(file.type || '').trim().toLowerCase();
    if (!ALLOWED_TYPES.includes(contentType)) {
      return jsonError(400, 'UNSUPPORTED_IMAGE', 'Photos must be JPEG or PNG.');
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.byteLength === 0) {
      return jsonError(400, 'UNSUPPORTED_IMAGE', 'The photo is empty.');
    }
    if (bytes.byteLength > MAX_BYTES) {
      return jsonError(413, 'IMAGE_TOO_LARGE', 'That photo is larger than 4 MB.');
    }

    const fallbackName = contentType === 'image/png' ? 'photo.png' : 'photo.jpg';
    const filename = typeof file.name === 'string' && file.name.trim() ? file.name.trim() : fallbackName;

    const result = await uploadImage({ bytes, filename, contentType });

    return json(
      {
        imageId: result.id,
        expiresAt: result.expiresAt ?? null,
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
