import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as mupdf from 'mupdf';
import { createLocalCatalog } from '../src/local-catalog.js';

const VALID_PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const VALID_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

function createSamplePdfBuffer() {
  const doc = new mupdf.PDFDocument();
  const page = doc.addPage([0, 0, 200, 200], 0, null, '');
  doc.insertPage(-1, page);
  const bytes = doc.saveToBuffer('compress').asUint8Array();
  doc.destroy();
  return Buffer.from(bytes);
}

test('createLocalCatalog scans images and PDF pages, paginates, and serves bytes', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'gruha-local-test-'));
  const dirA = path.join(tempRoot, 'plans-a');
  const dirB = path.join(tempRoot, 'drive-b', 'SUB_PROJECT');
  const cacheDir = path.join(tempRoot, 'cache');

  try {
    await import('node:fs/promises').then(async (fs) => {
      await fs.mkdir(dirA, { recursive: true });
      await fs.mkdir(dirB, { recursive: true });
    });

    await writeFile(path.join(dirA, 'unit-1.png'), VALID_PNG);
    await writeFile(path.join(dirA, 'unit-2.jpg'), VALID_JPG);
    await writeFile(path.join(dirB, 'brochure.pdf'), createSamplePdfBuffer());

    const catalog = createLocalCatalog({
      dirs: [dirA, path.join(tempRoot, 'drive-b')],
      cacheDir,
      pageSize: 2,
    });

    assert.equal(catalog.configured, true);
    assert.match(catalog.scope, /plans-a/);

    const page1 = await catalog.list(null);
    assert.equal(page1.items.length, 2);
    assert.equal(page1.total, 3);
    assert.ok(page1.nextPageToken);

    const page2 = await catalog.list(page1.nextPageToken);
    assert.equal(page2.items.length, 1);
    assert.equal(page2.nextPageToken, null);

    const allItems = [...page1.items, ...page2.items];
    const pdfItem = allItems.find((item) => item.sourceType === 'pdf-page');
    assert.ok(pdfItem);
    assert.equal(pdfItem.project, 'SUB_PROJECT');
    assert.equal(pdfItem.pageNumber, 1);
    assert.match(pdfItem.imageUrl, /^\/v1\/floor-plans\/images\/[0-9a-f-]{36}$/);

    const pdfImage = await catalog.getImage(pdfItem.id);
    assert.ok(pdfImage);
    assert.equal(pdfImage.mimeType, 'image/png');
    assert.ok(pdfImage.bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));

    const missing = await catalog.getImage('00000000-0000-0000-0000-000000000000');
    assert.equal(missing, null);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
