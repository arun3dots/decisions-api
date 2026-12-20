const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

function hasMatchingSignature(bytes, mimeType) {
  if (mimeType === 'image/jpeg') return bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  if (mimeType === 'image/png') return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

export function validateImage(body) {
  const image = body?.image;
  if (!image || typeof image !== 'object' || Array.isArray(image)) {
    throw new InputError('image must be an object');
  }
  if (!MIME_TYPES.has(image.mimeType)) {
    throw new InputError('image.mimeType must be image/jpeg, image/png, or image/webp');
  }
  if (Boolean(image.data) === Boolean(image.url)) {
    throw new InputError('Provide exactly one of image.data (base64) or image.url (HTTPS)');
  }
  if (image.url) {
    if (typeof image.url !== 'string') throw new InputError('image.url must be a string');
    let url;
    try { url = new URL(image.url); } catch { throw new InputError('image.url must be a valid HTTPS URL'); }
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
      throw new InputError('image.url must be a valid HTTPS URL without embedded credentials');
    }
    return { mimeType: image.mimeType, url: image.url };
  }
  if (typeof image.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)) {
    throw new InputError('image.data must be standard base64 without a data URI prefix');
  }
  if (image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
    throw new InputError('image.data exceeds the 10 MiB limit');
  }
  const bytes = Buffer.from(image.data, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || !hasMatchingSignature(bytes, image.mimeType)) {
    throw new InputError('image.data is empty, too large, or does not match image.mimeType');
  }
  return { mimeType: image.mimeType, data: image.data };
}
