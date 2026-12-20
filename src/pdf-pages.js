import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as mupdf from 'mupdf';

const DEFAULT_CACHE_DIR = path.resolve(process.cwd(), '.cache', 'pdf-pages');
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

function safeDestroy(resource) {
  if (resource && typeof resource.destroy === 'function') {
    try {
      resource.destroy();
    } catch {
      // Ignore cleanup errors on already-freed WASM handles.
    }
  }
}

function renderPageBytes(page, scale, maxBytes) {
  let pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false);
  try {
    const png = pixmap.asPNG();
    if (png.length <= maxBytes) {
      return { bytes: Buffer.from(png), ext: 'png', mimeType: 'image/png' };
    }
    const jpeg = pixmap.asJPEG(85);
    if (jpeg.length <= maxBytes) {
      return { bytes: Buffer.from(jpeg), ext: 'jpg', mimeType: 'image/jpeg' };
    }
  } finally {
    safeDestroy(pixmap);
  }

  for (const fallbackScale of [1.0, 0.8]) {
    pixmap = page.toPixmap(mupdf.Matrix.scale(fallbackScale, fallbackScale), mupdf.ColorSpace.DeviceRGB, false);
    try {
      const jpeg = pixmap.asJPEG(fallbackScale === 1.0 ? 80 : 75);
      if (jpeg.length <= maxBytes) {
        return { bytes: Buffer.from(jpeg), ext: 'jpg', mimeType: 'image/jpeg' };
      }
    } finally {
      safeDestroy(pixmap);
    }
  }
  return null;
}

/**
 * Renders page 1 and extracts a trimmed plain-text excerpt from an in-memory PDF
 * buffer so RERA PDFs can be classified without temp-file overhead.
 */
export function renderPdfFirstPageFromBuffer(
  pdfBytes,
  { scale = 1.2, maxBytes = 4 * 1024 * 1024, maxTextChars = 1500 } = {},
) {
  let doc;
  let page;
  let stext;
  try {
    doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
    if (doc.needsPassword()) {
      return { pageCount: 0, textExcerpt: '', image: null, encrypted: true };
    }
    const pageCount = doc.countPages();
    if (pageCount === 0) {
      return { pageCount: 0, textExcerpt: '', image: null, encrypted: false };
    }
    page = doc.loadPage(0);
    let textExcerpt = '';
    try {
      stext = page.toStructuredText('preserve-whitespace');
      textExcerpt = String(stext?.asText?.() ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxTextChars);
    } finally {
      safeDestroy(stext);
    }
    const rendered = renderPageBytes(page, scale, maxBytes);
    const image = rendered ? { bytes: rendered.bytes, mimeType: rendered.mimeType } : null;
    return { pageCount, textExcerpt, image, encrypted: false };
  } finally {
    safeDestroy(page);
    safeDestroy(doc);
  }
}

/**
 * Renders PDF pages into cached PNG/JPEG files so each page can be served as an
 * image preview and scored independently by the Gemini Decisions API.
 */
export async function renderPdfToPages(
  pdfPath,
  {
    cacheDir = DEFAULT_CACHE_DIR,
    scale = Number(process.env.LOCAL_PDF_SCALE ?? 1.5),
    maxPages = Number(process.env.LOCAL_PDF_MAX_PAGES ?? 30),
    maxBytes = DEFAULT_MAX_BYTES,
  } = {},
) {
  const resolvedPath = path.resolve(pdfPath);
  const info = await stat(resolvedPath);
  const cacheKey = createHash('sha256')
    .update(`${resolvedPath}:${info.size}:${info.mtimeMs}:${scale}:${maxPages}`)
    .digest('hex')
    .slice(0, 24);
  const entryDir = path.join(cacheDir, cacheKey);
  const manifestPath = path.join(entryDir, 'manifest.json');

  if (existsSync(manifestPath)) {
    try {
      const cached = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (Array.isArray(cached.pages) && cached.pages.every((page) => existsSync(page.filePath))) {
        return cached;
      }
    } catch {
      // Fall through and re-render if cache manifest is corrupt.
    }
  }

  let doc;
  try {
    const pdfBytes = await readFile(resolvedPath);
    doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
    if (doc.needsPassword()) {
      console.error(`Skipping password-protected PDF: ${resolvedPath}`);
      return { pageCount: 0, renderedPages: 0, pages: [] };
    }

    const pageCount = doc.countPages();
    const limit = Math.min(pageCount, Math.max(1, maxPages));
    await mkdir(entryDir, { recursive: true });

    const pages = [];
    for (let index = 0; index < limit; index++) {
      let page;
      try {
        page = doc.loadPage(index);
        const rendered = renderPageBytes(page, scale, maxBytes);
        if (!rendered) {
          console.warn(`Skipping oversized rendered PDF page ${index + 1} of ${resolvedPath}`);
          continue;
        }
        const pageNumber = index + 1;
        const fileName = `page-${String(pageNumber).padStart(3, '0')}.${rendered.ext}`;
        const filePath = path.join(entryDir, fileName);
        await writeFile(filePath, rendered.bytes);
        pages.push({
          pageNumber,
          filePath,
          mimeType: rendered.mimeType,
          sizeBytes: rendered.bytes.length,
        });
      } finally {
        safeDestroy(page);
      }
    }

    const manifest = {
      sourcePath: resolvedPath,
      pageCount,
      renderedPages: pages.length,
      pages,
    };
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    return manifest;
  } catch (error) {
    console.error(`Failed to render PDF ${resolvedPath}:`, error);
    return { pageCount: 0, renderedPages: 0, pages: [] };
  } finally {
    safeDestroy(doc);
  }
}
