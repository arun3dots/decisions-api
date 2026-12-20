import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as mupdf from 'mupdf';
import { normalizeImageForAnalysis } from '../src/image-resize.js';

function createSamplePngBuffer(width = 1000, height = 800) {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  pixmap.clear(235);
  const png = Buffer.from(pixmap.asPNG());
  pixmap.destroy();
  return png;
}

test('normalizeImageForAnalysis passes through images within maxBytes unchanged', () => {
  const small = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const result = normalizeImageForAnalysis(small, 'image/png', { maxBytes: 1024 });
  assert.equal(result.compressed, false);
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.bytes, small);
});

test('normalizeImageForAnalysis downscales and re-encodes oversized PNG to valid JPEG', () => {
  const png = createSamplePngBuffer(1200, 900);
  const result = normalizeImageForAnalysis(png, 'image/png', {
    maxBytes: png.length - 1,
    maxDimension: 600,
    quality: 80,
  });
  assert.equal(result.compressed, true);
  assert.equal(result.mimeType, 'image/jpeg');
  assert.ok(result.bytes.length < png.length);
  assert.ok(result.bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])));
});
