// Client-side image prep for try-on uploads.
//
// Clothsy accepts JPEG/PNG up to 4 MB. We decode the chosen file (applying
// EXIF orientation), flatten transparency onto white, scale the longest edge
// to 1600px and encode as JPEG under 3.5 MB.

export const MAX_SOURCE_BYTES = 40 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const TARGET_UPLOAD_BYTES = 3.5 * 1024 * 1024;
export const MAX_EDGE_PX = 1600;

const ALLOWED_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);
const HEIC_TYPES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
]);
const ALLOWED_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp']);
const HEIC_EXTENSIONS = new Set(['heic', 'heif']);

export class ImagePrepError extends Error {
  constructor(message, code = 'IMAGE_PREP_FAILED') {
    super(message);
    this.name = 'ImagePrepError';
    this.code = code;
  }
}

function extensionOf(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return match ? match[1].toLowerCase() : '';
}

/** Throws a friendly ImagePrepError if the file can't be used. */
export function validateImageFile(file) {
  if (!file || typeof file.size !== 'number') {
    throw new ImagePrepError('Choose a photo to upload.', 'UNSUPPORTED_IMAGE');
  }
  if (file.size === 0) {
    throw new ImagePrepError('That photo is empty. Choose another one.', 'UNSUPPORTED_IMAGE');
  }
  if (file.size > MAX_SOURCE_BYTES) {
    throw new ImagePrepError('That photo is too large to open. Choose a smaller photo.', 'IMAGE_TOO_LARGE');
  }

  const type = String(file.type || '').toLowerCase().split(';')[0].trim();
  const ext = extensionOf(file.name);

  if (HEIC_TYPES.has(type) || HEIC_EXTENSIONS.has(ext)) {
    throw new ImagePrepError(
      'HEIC photos aren’t supported here. On iPhone, set Settings → Camera → Formats → Most Compatible, or export the photo as JPEG and try again.',
      'UNSUPPORTED_IMAGE'
    );
  }
  if (!ALLOWED_TYPES.has(type) && !ALLOWED_EXTENSIONS.has(ext)) {
    throw new ImagePrepError('Use a JPEG, PNG or WebP photo.', 'UNSUPPORTED_IMAGE');
  }
}

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          cleanup: () => {
            if (typeof bitmap.close === 'function') bitmap.close();
          },
        };
      }
    } catch {
      // Fall through to the <img> decoder (older browsers, odd encodings).
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('decode failed'));
      img.src = url;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) throw new Error('empty image');
    return { source: img, width, height, cleanup: () => URL.revokeObjectURL(url) };
  } catch {
    URL.revokeObjectURL(url);
    throw new ImagePrepError(
      'We couldn’t open that photo. Try a JPEG or PNG copy of it.',
      'IMAGE_DECODE_FAILED'
    );
  }
}

function drawCanvas(source, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new ImagePrepError('We couldn’t prepare that photo. Try another one.');
  }
  // Flatten transparency onto white so it never turns black in the JPEG.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function canvasToJpeg(canvas, quality) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new ImagePrepError('We couldn’t prepare that photo. Try another one.'));
      }, 'image/jpeg', quality);
    } catch {
      reject(new ImagePrepError('We couldn’t prepare that photo. Try another one.'));
    }
  });
}

async function encodeUnderBudget(canvas) {
  const qualities = [0.9, 0.82, 0.74, 0.66, 0.58];

  for (const quality of qualities) {
    const blob = await canvasToJpeg(canvas, quality);
    if (blob.size <= TARGET_UPLOAD_BYTES) {
      return { blob, width: canvas.width, height: canvas.height };
    }
  }

  // Extremely detailed images can stay large at 1600px. Step the size down.
  let working = canvas;
  for (const maxEdge of [1280, 1024, 800]) {
    const scale = Math.min(1, maxEdge / Math.max(working.width, working.height));
    if (scale >= 1) continue;
    working = drawCanvas(working, working.width * scale, working.height * scale);
    for (const quality of [0.82, 0.7, 0.58]) {
      const blob = await canvasToJpeg(working, quality);
      if (blob.size <= TARGET_UPLOAD_BYTES) {
        return { blob, width: working.width, height: working.height };
      }
    }
  }

  throw new ImagePrepError(
    'That photo is still too large after resizing. Try a smaller photo.',
    'IMAGE_TOO_LARGE'
  );
}

/**
 * Turn a chosen file into a white-backed JPEG ready for POST /api/tryons/upload.
 * @param {File} file
 * @returns {Promise<{ blob: Blob, width: number, height: number, bytes: number, originalName: string }>}
 */
export async function prepareImageFile(file) {
  validateImageFile(file);

  const decoded = await decodeImage(file);
  try {
    const scale = Math.min(1, MAX_EDGE_PX / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    const canvas = drawCanvas(decoded.source, width, height);
    const encoded = await encodeUnderBudget(canvas);
    return {
      blob: encoded.blob,
      width: encoded.width,
      height: encoded.height,
      bytes: encoded.blob.size,
      originalName: file.name || 'photo',
    };
  } finally {
    decoded.cleanup();
  }
}
