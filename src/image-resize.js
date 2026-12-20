import * as mupdf from 'mupdf';

export const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

function safeDestroy(resource) {
  if (resource && typeof resource.destroy === 'function') {
    try {
      resource.destroy();
    } catch {
      // Ignore cleanup errors on already-freed WASM handles.
    }
  }
}

function encodeScaledJpeg(page, bounds, maxDimension, quality) {
  const width = Math.max(1, bounds[2] - bounds[0]);
  const height = Math.max(1, bounds[3] - bounds[1]);
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false);
  try {
    return Buffer.from(pixmap.asJPEG(quality));
  } finally {
    safeDestroy(pixmap);
  }
}

/**
 * Downscales and re-encodes images exceeding maxBytes to JPEG so oversized
 * Gruha or local PNGs (e.g., 21 MiB 4500x3000 renders) fit cleanly within API limits.
 */
export function normalizeImageForAnalysis(
  bytes,
  mimeType,
  { maxBytes = DEFAULT_MAX_IMAGE_BYTES, maxDimension = 2400, quality = 85 } = {},
) {
  if (bytes.length <= maxBytes) {
    return { bytes, mimeType, compressed: false };
  }

  let doc;
  let page;
  try {
    doc = mupdf.Document.openDocument(bytes, mimeType);
    page = doc.loadPage(0);
    const bounds = page.getBounds();

    const firstPass = encodeScaledJpeg(page, bounds, maxDimension, quality);
    if (firstPass.length <= maxBytes) {
      return { bytes: firstPass, mimeType: 'image/jpeg', compressed: true };
    }

    const secondPass = encodeScaledJpeg(page, bounds, Math.min(maxDimension, 1600), Math.min(quality, 80));
    if (secondPass.length <= maxBytes) {
      return { bytes: secondPass, mimeType: 'image/jpeg', compressed: true };
    }

    throw new Error('Image still exceeds limit after compression');
  } finally {
    safeDestroy(page);
    safeDestroy(doc);
  }
}
