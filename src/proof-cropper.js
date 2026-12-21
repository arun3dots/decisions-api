import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as mupdf from 'mupdf';

function safeDestroy(resource) {
  if (resource && typeof resource.destroy === 'function') {
    try {
      resource.destroy();
    } catch {
      // Ignore cleanup errors on already-freed WASM handles.
    }
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Parses a normalized [ymin, xmin, ymax, xmax] bounding box (0..1000 scale)
 * from either an Array or a comma-separated string.
 */
export function parseNormalizedBbox(raw) {
  if (!raw) return null;
  let parts;
  if (Array.isArray(raw)) {
    parts = raw.map(Number);
  } else if (typeof raw === 'string') {
    parts = raw
      .replace(/^\[|\]$/g, '')
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
  } else if (typeof raw === 'object') {
    const ymin = Number(raw.ymin ?? raw.y0 ?? raw.top);
    const xmin = Number(raw.xmin ?? raw.x0 ?? raw.left);
    const ymax = Number(raw.ymax ?? raw.y1 ?? raw.bottom);
    const xmax = Number(raw.xmax ?? raw.x1 ?? raw.right);
    parts = [ymin, xmin, ymax, xmax];
  } else {
    return null;
  }

  if (!parts || parts.length < 4 || parts.slice(0, 4).some((n) => !Number.isFinite(n))) {
    return null;
  }

  let [y0, x0, y1, x1] = parts;
  // Support 0..1 floats if a caller or model emitted fractional normalized coords.
  if (Math.max(Math.abs(y0), Math.abs(x0), Math.abs(y1), Math.abs(x1)) <= 1.05 && Math.max(y1, x1) > 0) {
    y0 *= 1000;
    x0 *= 1000;
    y1 *= 1000;
    x1 *= 1000;
  }

  const ymin = clamp(Math.min(y0, y1), 0, 1000);
  const ymax = clamp(Math.max(y0, y1), 0, 1000);
  const xmin = clamp(Math.min(x0, x1), 0, 1000);
  const xmax = clamp(Math.max(x0, x1), 0, 1000);

  if (ymax - ymin < 6 || xmax - xmin < 6) {
    return null;
  }
  return [Math.round(ymin), Math.round(xmin), Math.round(ymax), Math.round(xmax)];
}

export function formatNormalizedBbox(bbox) {
  const parsed = parseNormalizedBbox(bbox);
  return parsed ? parsed.join(',') : '';
}

function rectToNormalizedBbox(rect, pageBounds) {
  const [px0, py0, px1, py1] = pageBounds;
  const pw = Math.max(1, px1 - px0);
  const ph = Math.max(1, py1 - py0);
  const ymin = clamp(Math.round(((rect[1] - py0) / ph) * 1000), 0, 1000);
  const xmin = clamp(Math.round(((rect[0] - px0) / pw) * 1000), 0, 1000);
  const ymax = clamp(Math.round(((rect[3] - py0) / ph) * 1000), 0, 1000);
  const xmax = clamp(Math.round(((rect[2] - px0) / pw) * 1000), 0, 1000);
  return [ymin, xmin, ymax, xmax];
}

function normalizedBboxToPageRect(bboxNorm, pageBounds) {
  const [ymin, xmin, ymax, xmax] = bboxNorm;
  const [px0, py0, px1, py1] = pageBounds;
  const pw = Math.max(1, px1 - px0);
  const ph = Math.max(1, py1 - py0);
  return [
    px0 + (xmin / 1000) * pw,
    py0 + (ymin / 1000) * ph,
    px0 + (xmax / 1000) * pw,
    py0 + (ymax / 1000) * ph,
  ];
}

function quadsToRect(quads) {
  if (!Array.isArray(quads) || quads.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const quad of quads) {
    if (!Array.isArray(quad) || quad.length < 8) continue;
    for (let i = 0; i < 8; i += 2) {
      const x = Number(quad[i]);
      const y = Number(quad[i + 1]);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return [minX, minY, maxX, maxY];
}

function rectCenterDistance(a, b) {
  const ax = (a[0] + a[2]) / 2;
  const ay = (a[1] + a[3]) / 2;
  const bx = (b[0] + b[2]) / 2;
  const by = (b[1] + b[3]) / 2;
  return Math.hypot(ax - bx, ay - by);
}

function unionRects(a, b) {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}

function buildSearchNeedles(proofExcerpt) {
  const clean = String(proofExcerpt ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length < 8) return [];

  const needles = [];
  const pushUnique = (s) => {
    const trimmed = s.trim();
    if (trimmed.length >= 8 && !needles.includes(trimmed)) {
      needles.push(trimmed);
    }
  };

  pushUnique(clean.slice(0, 95));
  // Split on punctuation/ellipsis in case the excerpt combined two lines or clauses.
  for (const segment of clean.split(/[…;|•\n]|(?:\.\.\.)/)) {
    const seg = segment.trim();
    if (seg.length >= 12) {
      pushUnique(seg.slice(0, 75));
      if (seg.length > 36) {
        pushUnique(seg.slice(0, 38));
      }
    }
  }
  if (clean.length > 42) {
    pushUnique(clean.slice(0, 42));
  }
  return needles.slice(0, 6);
}

function searchTextRectOnPage(page, proofExcerpt, hintRect = null) {
  if (typeof page.search !== 'function') return null;
  const needles = buildSearchNeedles(proofExcerpt);
  for (const needle of needles) {
    let matches;
    try {
      matches = page.search(needle);
    } catch {
      matches = null;
    }
    if (!Array.isArray(matches) || matches.length === 0) continue;

    const candidateRects = matches.map(quadsToRect).filter(Boolean);
    if (candidateRects.length === 0) continue;

    if (hintRect) {
      candidateRects.sort((a, b) => rectCenterDistance(a, hintRect) - rectCenterDistance(b, hintRect));
    }
    return candidateRects[0];
  }
  return null;
}

function expandAndClampCropRect(rect, pageBounds, { padRatio = 0.12, minWidthRatio = 0.22, minHeightRatio = 0.13 } = {}) {
  const [px0, py0, px1, py1] = pageBounds;
  const pw = Math.max(1, px1 - px0);
  const ph = Math.max(1, py1 - py0);

  let [x0, y0, x1, y1] = rect;
  const rawW = Math.max(4, x1 - x0);
  const rawH = Math.max(4, y1 - y0);

  const padX = Math.max(rawW * padRatio, pw * 0.045);
  const padY = Math.max(rawH * padRatio, ph * 0.038);
  x0 -= padX;
  x1 += padX;
  y0 -= padY;
  y1 += padY;

  const minW = pw * minWidthRatio;
  const minH = ph * minHeightRatio;
  if (x1 - x0 < minW) {
    const cx = (x0 + x1) / 2;
    x0 = cx - minW / 2;
    x1 = cx + minW / 2;
  }
  if (y1 - y0 < minH) {
    const cy = (y0 + y1) / 2;
    y0 = cy - minH / 2;
    y1 = cy + minH / 2;
  }

  // Shift inside page bounds before hard clamping so edges stay well-framed.
  if (x0 < px0) {
    x1 = Math.min(px1, x1 + (px0 - x0));
    x0 = px0;
  }
  if (x1 > px1) {
    x0 = Math.max(px0, x0 - (x1 - px1));
    x1 = px1;
  }
  if (y0 < py0) {
    y1 = Math.min(py1, y1 + (py0 - y0));
    y0 = py0;
  }
  if (y1 > py1) {
    y0 = Math.max(py0, y0 - (y1 - py1));
    y1 = py1;
  }

  return [
    clamp(x0, px0, px1 - 1),
    clamp(y0, py0, py1 - 1),
    clamp(x1, px0 + 1, px1),
    clamp(y1, py0 + 1, py1),
  ];
}

function rasterizeSubRect(page, cropRect, scale) {
  const pixBounds = [
    Math.floor(cropRect[0] * scale),
    Math.floor(cropRect[1] * scale),
    Math.max(Math.floor(cropRect[0] * scale) + 2, Math.ceil(cropRect[2] * scale)),
    Math.max(Math.floor(cropRect[1] * scale) + 2, Math.ceil(cropRect[3] * scale)),
  ];
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, pixBounds, false);
  let device;
  try {
    pixmap.clear(255);
    device = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pixmap);
    page.run(device, mupdf.Matrix.identity);
    device.close();
    return {
      width: pixmap.getWidth(),
      height: pixmap.getHeight(),
      pngBytes: Buffer.from(pixmap.asPNG()),
    };
  } finally {
    safeDestroy(device);
    safeDestroy(pixmap);
  }
}

function cropProofFromOpenDocument(doc, {
  isPdf = true,
  pageNumber = 1,
  bboxNorm = null,
  proofExcerpt = '',
  padRatio = 0.12,
  minDimensionPx = 820,
  maxDimensionPx = 1480,
  maxOutputBytes = 480 * 1024,
} = {}) {
  const parsedBbox = parseNormalizedBbox(bboxNorm);
  let page;
  try {
    if (doc.needsPassword()) return null;
    const pageCount = doc.countPages();
    if (pageCount <= 0) return null;

    const targetIndex = clamp(Math.round(Number(pageNumber) || 1) - 1, 0, pageCount - 1);
    page = doc.loadPage(targetIndex);
    const pageBounds = page.getBounds();
    const pw = Math.max(1, pageBounds[2] - pageBounds[0]);
    const ph = Math.max(1, pageBounds[3] - pageBounds[1]);

    const visionRect = parsedBbox ? normalizedBboxToPageRect(parsedBbox, pageBounds) : null;
    const textRect = isPdf ? searchTextRectOnPage(page, proofExcerpt, visionRect) : null;

    let targetRect = null;
    let method = 'none';
    if (textRect && visionRect) {
      const maxMergeDist = Math.hypot(pw, ph) * 0.28;
      if (rectCenterDistance(textRect, visionRect) <= maxMergeDist) {
        targetRect = unionRects(textRect, visionRect);
        method = 'hybrid';
      } else {
        targetRect = textRect;
        method = 'text_search';
      }
    } else if (textRect) {
      targetRect = textRect;
      method = 'text_search';
    } else if (visionRect) {
      targetRect = visionRect;
      method = 'vision_bbox';
    } else {
      return null;
    }

    const paddedRect = expandAndClampCropRect(targetRect, pageBounds, {
      padRatio,
      minWidthRatio: isPdf ? 0.30 : 0.22,
      minHeightRatio: isPdf ? 0.14 : 0.16,
    });

    const cropW = Math.max(1, paddedRect[2] - paddedRect[0]);
    const cropH = Math.max(1, paddedRect[3] - paddedRect[1]);
    const longestPts = Math.max(cropW, cropH);

    const desiredScale = clamp(
      Math.max(minDimensionPx / longestPts, Math.min(maxDimensionPx / longestPts, isPdf ? 2.6 : 1.5)),
      isPdf ? 1.35 : 0.55,
      isPdf ? 4.2 : 2.2,
    );
    const finalScale = Math.min(desiredScale, maxDimensionPx / longestPts);

    const rendered = rasterizeSubRect(page, paddedRect, finalScale);
    const resolvedBboxNorm = rectToNormalizedBbox(paddedRect, pageBounds);

    if (rendered.pngBytes.length <= maxOutputBytes) {
      return {
        bytes: rendered.pngBytes,
        mimeType: 'image/png',
        ext: 'png',
        width: rendered.width,
        height: rendered.height,
        pageNumber: targetIndex + 1,
        bboxNorm: resolvedBboxNorm,
        method,
      };
    }

    // Re-rasterize directly to JPEG if PNG exceeded budget (common on textured satellite/photo scans).
    const pixBounds = [
      Math.floor(paddedRect[0] * finalScale),
      Math.floor(paddedRect[1] * finalScale),
      Math.max(Math.floor(paddedRect[0] * finalScale) + 2, Math.ceil(paddedRect[2] * finalScale)),
      Math.max(Math.floor(paddedRect[1] * finalScale) + 2, Math.ceil(paddedRect[3] * finalScale)),
    ];
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, pixBounds, false);
    let device;
    try {
      pixmap.clear(255);
      device = new mupdf.DrawDevice(mupdf.Matrix.scale(finalScale, finalScale), pixmap);
      page.run(device, mupdf.Matrix.identity);
      device.close();
      const jpegBytes = Buffer.from(pixmap.asJPEG(88));
      return {
        bytes: jpegBytes,
        mimeType: 'image/jpeg',
        ext: 'jpg',
        width: pixmap.getWidth(),
        height: pixmap.getHeight(),
        pageNumber: targetIndex + 1,
        bboxNorm: resolvedBboxNorm,
        method,
      };
    } finally {
      safeDestroy(device);
      safeDestroy(pixmap);
    }
  } finally {
    safeDestroy(page);
  }
}

/**
 * Crops a high-clarity visual proof snippet from either a PDF page or an image buffer.
 * Combines MuPDF native vector text search (when `proofExcerpt` matches selectable PDF text)
 * with Gemini normalized `[ymin, xmin, ymax, xmax]` (0..1000) vision bounding boxes.
 */
export function cropProofFromDocument({
  bytes,
  mimeType = 'application/pdf',
  pageNumber = 1,
  bboxNorm = null,
  proofExcerpt = '',
  padRatio = 0.12,
  minDimensionPx = 820,
  maxDimensionPx = 1480,
  maxOutputBytes = 480 * 1024,
} = {}) {
  if (!bytes || !bytes.length) {
    return null;
  }

  const normalizedMime = String(mimeType || 'application/pdf').split(';')[0].trim().toLowerCase();
  const isPdf = normalizedMime === 'application/pdf';
  let doc;
  try {
    doc = mupdf.Document.openDocument(bytes, normalizedMime);
    return cropProofFromOpenDocument(doc, {
      isPdf,
      pageNumber,
      bboxNorm,
      proofExcerpt,
      padRatio,
      minDimensionPx,
      maxDimensionPx,
      maxOutputBytes,
    });
  } finally {
    safeDestroy(doc);
  }
}

function sanitizePathSegment(value, fallback = 'unknown') {
  const clean = String(value ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean || fallback;
}

/**
 * Saves a cropped proof image under `<outputDir>/proof-crops/<projectId>/<factId>.<ext>`
 * and returns portable forward-slash relative path for Phase 1 CSVs.
 */
export async function saveProofCrop({
  outputDir = path.resolve(process.cwd(), 'reports'),
  projectId,
  factId,
  cropResult,
} = {}) {
  if (!cropResult?.bytes?.length) return null;
  const safeProject = sanitizePathSegment(projectId, 'project');
  const safeFact = sanitizePathSegment(factId, 'fact');
  const ext = cropResult.ext === 'jpg' ? 'jpg' : 'png';
  const fileName = `${safeFact}.${ext}`;
  const dirPath = path.join(outputDir, 'proof-crops', safeProject);
  await mkdir(dirPath, { recursive: true });
  const absPath = path.join(dirPath, fileName);
  await writeFile(absPath, cropResult.bytes);

  const relFromCwd = path.relative(process.cwd(), absPath).split(path.sep).join('/');
  const relPath = relFromCwd.startsWith('..')
    ? `reports/proof-crops/${safeProject}/${fileName}`
    : relFromCwd;

  return {
    absPath,
    relPath,
    fileName,
    projectDir: safeProject,
    sizeBytes: cropResult.bytes.length,
    width: cropResult.width,
    height: cropResult.height,
    mimeType: cropResult.mimeType,
  };
}

/**
 * Opens a PDF once for exhaustive all-page inspection and reusable high-DPI proof cropping.
 * Always call `reader.close()` in a `finally` block to release MuPDF WASM memory.
 */
export function openPdfForDeepInspection(
  pdfBytes,
  {
    maxPages = null,
    maxTextPerPage = 6000,
  } = {},
) {
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  const close = () => safeDestroy(doc);

  try {
    if (doc.needsPassword()) {
      return { pageCount: 0, inspectedPageCount: 0, encrypted: true, pages: [], renderPageImage: () => null, cropProof: () => null, close };
    }
    const pageCount = doc.countPages();
    if (pageCount === 0) {
      return { pageCount: 0, inspectedPageCount: 0, encrypted: false, pages: [], renderPageImage: () => null, cropProof: () => null, close };
    }

    const limit = Number.isSafeInteger(maxPages) && maxPages > 0 ? Math.min(pageCount, maxPages) : pageCount;
    const pages = [];
    for (let i = 0; i < limit; i++) {
      let page;
      let stext;
      try {
        page = doc.loadPage(i);
        const bounds = page.getBounds();
        const widthPt = Math.max(1, bounds[2] - bounds[0]);
        const heightPt = Math.max(1, bounds[3] - bounds[1]);
        let text = '';
        try {
          stext = page.toStructuredText('preserve-whitespace');
          text = String(stext?.asText?.() ?? '')
            .replace(/[ \t]+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        } finally {
          safeDestroy(stext);
        }
        pages.push({
          pageNumber: i + 1,
          pageIndex: i,
          text: text.slice(0, maxTextPerPage),
          rawTextLength: text.length,
          widthPt,
          heightPt,
        });
      } finally {
        safeDestroy(page);
      }
    }

    const renderPageImage = (
      pageNumber,
      {
        scale = 1.35,
        maxDimension = 1800,
        maxImageBytes = 2.6 * 1024 * 1024,
        jpegQuality = 82,
      } = {},
    ) => {
      const idx = clamp(Math.round(Number(pageNumber) || 1) - 1, 0, pageCount - 1);
      let page;
      let pixmap;
      try {
        page = doc.loadPage(idx);
        const bounds = page.getBounds();
        const longestPt = Math.max(1, bounds[2] - bounds[0], bounds[3] - bounds[1]);
        const safeScale = clamp(Math.min(scale, maxDimension / longestPt), 0.15, 3.0);
        pixmap = page.toPixmap(mupdf.Matrix.scale(safeScale, safeScale), mupdf.ColorSpace.DeviceRGB, false);
        let bytes = Buffer.from(pixmap.asPNG());
        let mimeType = 'image/png';
        if (bytes.length > maxImageBytes) {
          bytes = Buffer.from(pixmap.asJPEG(jpegQuality));
          mimeType = 'image/jpeg';
        }
        if (bytes.length > maxImageBytes) {
          bytes = Buffer.from(pixmap.asJPEG(66));
          mimeType = 'image/jpeg';
        }
        return bytes.length <= maxImageBytes
          ? { bytes, mimeType, width: pixmap.getWidth(), height: pixmap.getHeight() }
          : null;
      } finally {
        safeDestroy(pixmap);
        safeDestroy(page);
      }
    };

    const cropProof = (options = {}) => cropProofFromOpenDocument(doc, { ...options, isPdf: true });

    return {
      pageCount,
      inspectedPageCount: limit,
      encrypted: false,
      pages,
      renderPageImage,
      cropProof,
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}

/**
 * Groups all pages of a PDF into inspection batches so every page is read:
 * - Architectural drawing sheets: 1-2 high-res pages per batch
 * - Scanned/image-heavy pages (low embedded text): 2-3 pages per batch
 * - Text-rich legal/financial pages: 4-5 pages per batch
 */
export function planPdfPageBatches(
  pages = [],
  {
    isDrawing = false,
    drawingBatchSize = 1,
    scannedBatchSize = 2,
    textBatchSize = 4,
    textRichThreshold = 140,
  } = {},
) {
  if (!Array.isArray(pages) || pages.length === 0) return [];
  if (isDrawing) {
    const out = [];
    for (let i = 0; i < pages.length; i += Math.max(1, drawingBatchSize)) {
      out.push({ kind: 'drawing', pages: pages.slice(i, i + Math.max(1, drawingBatchSize)) });
    }
    return out;
  }

  const batches = [];
  let current = [];
  let currentKind = null;
  const flush = () => {
    if (current.length > 0) {
      batches.push({ kind: currentKind, pages: current });
      current = [];
      currentKind = null;
    }
  };

  for (const pg of pages) {
    const kind = (pg.rawTextLength || pg.text?.length || 0) >= textRichThreshold ? 'text' : 'scanned';
    const maxSize = kind === 'text' ? Math.max(1, textBatchSize) : Math.max(1, scannedBatchSize);
    if (currentKind && currentKind !== kind) flush();
    currentKind = kind;
    current.push(pg);
    if (current.length >= maxSize) flush();
  }
  flush();
  return batches;
}

/**
 * Renders multi-page summary slices of a PDF buffer for LLM deep inspection:
 * extracts text from every page (up to `scanLimit` pages) and renders images for
 * the highest-signal pages (first page, stamp/signature/schedule pages, etc.).
 */
export function extractPdfPagesForInspection(
  pdfBytes,
  {
    scanLimit = 25,
    maxRenderedPages = 4,
    scale = 1.35,
    maxImageBytes = 3 * 1024 * 1024,
    maxTextPerPage = 2400,
    priorityKeywords = [],
  } = {},
) {
  let doc;
  try {
    doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
    if (doc.needsPassword()) {
      return { pageCount: 0, encrypted: true, pages: [], selectedPages: [] };
    }
    const pageCount = doc.countPages();
    if (pageCount === 0) {
      return { pageCount: 0, encrypted: false, pages: [], selectedPages: [] };
    }

    const inspectCount = Math.min(pageCount, Math.max(1, scanLimit));
    const pageSummaries = [];
    const lowerKeywords = priorityKeywords.map((k) => String(k).toLowerCase()).filter(Boolean);

    for (let i = 0; i < inspectCount; i++) {
      let page;
      let stext;
      try {
        page = doc.loadPage(i);
        let text = '';
        try {
          stext = page.toStructuredText('preserve-whitespace');
          text = String(stext?.asText?.() ?? '')
            .replace(/[ \t]+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        } finally {
          safeDestroy(stext);
        }

        const lower = text.toLowerCase();
        let score = 0;
        if (i === 0) score += 100; // Always include page 1 (title/header/NOC subject)
        if (i === pageCount - 1 || i === inspectCount - 1) score += 18; // Final signature/validity stamp page
        for (const kw of lowerKeywords) {
          if (lower.includes(kw)) score += 12;
        }
        if (/\b(condition|valid|expiry|height|voltage|kv|borewell|tanker|affidavit|mortgage|charge|grace period|compensation|schedule)\b/i.test(text)) {
          score += 15;
        }
        if (text.length < 40) {
          // Likely a scanned image page — render early pages so vision can read them!
          score += i < 3 ? 25 : 4;
        }

        pageSummaries.push({
          pageNumber: i + 1,
          pageIndex: i,
          text: text.slice(0, maxTextPerPage),
          rawTextLength: text.length,
          score,
        });
      } finally {
        safeDestroy(page);
      }
    }

    const chosenIndices = new Set(
      [...pageSummaries]
        .sort((a, b) => b.score - a.score || a.pageNumber - b.pageNumber)
        .slice(0, Math.max(1, maxRenderedPages))
        .map((p) => p.pageIndex),
    );

    const selectedPages = [];
    for (const summary of pageSummaries) {
      if (!chosenIndices.has(summary.pageIndex)) continue;
      let page;
      let pixmap;
      try {
        page = doc.loadPage(summary.pageIndex);
        pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false);
        let bytes = Buffer.from(pixmap.asPNG());
        let mimeType = 'image/png';
        if (bytes.length > maxImageBytes) {
          bytes = Buffer.from(pixmap.asJPEG(84));
          mimeType = 'image/jpeg';
        }
        selectedPages.push({
          pageNumber: summary.pageNumber,
          text: summary.text,
          image: bytes.length <= maxImageBytes ? { bytes, mimeType } : null,
        });
      } finally {
        safeDestroy(pixmap);
        safeDestroy(page);
      }
    }

    return {
      pageCount,
      encrypted: false,
      pages: pageSummaries.map(({ pageNumber, text, rawTextLength }) => ({ pageNumber, text, rawTextLength })),
      selectedPages,
    };
  } finally {
    safeDestroy(doc);
  }
}

function escapePdfString(text) {
  return String(text ?? '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildMinimalVectorPdf({ width = 760, height = 480, streamCommands = [] }) {
  const stream = streamCommands.join('\n');
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >> endobj`,
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj',
    '6 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${obj}\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function pdfCircleCommands(cx, cy, r) {
  const k = 0.5522847498 * r;
  return [
    `${(cx + r).toFixed(2)} ${cy.toFixed(2)} m`,
    `${(cx + r).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx + k).toFixed(2)} ${(cy + r).toFixed(2)} ${cx.toFixed(2)} ${(cy + r).toFixed(2)} c`,
    `${(cx - k).toFixed(2)} ${(cy + r).toFixed(2)} ${(cx - r).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx - r).toFixed(2)} ${cy.toFixed(2)} c`,
    `${(cx - r).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx - k).toFixed(2)} ${(cy - r).toFixed(2)} ${cx.toFixed(2)} ${(cy - r).toFixed(2)} c`,
    `${(cx + k).toFixed(2)} ${(cy - r).toFixed(2)} ${(cx + r).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx + r).toFixed(2)} ${cy.toFixed(2)} c`,
  ].join(' ');
}

const CATEGORY_COLORS = {
  electric: [0.86, 0.16, 0.18],
  water: [0.09, 0.47, 0.82],
  rail_road: [0.85, 0.46, 0.05],
  nuisance: [0.58, 0.18, 0.72],
  access_road: [0.32, 0.41, 0.52],
};

/**
 * Generates a crisp vector cartographic radar map PNG (500m radius around project parcel)
 * showing exact site polygon + nearby power lines, drains/lakes, rail/highways, and distances.
 */
export function renderGeoHazardProofCard({
  projectName = 'Project Site',
  lat,
  lng,
  radiusM = 500,
  sitePolygonCoords = null,
  features = [],
  verdict = 'INFO',
  headline = '500m Geo-Surroundings Spatial Scan',
} = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const width = 780;
  const height = 470;
  const mapCx = 225;
  const mapCy = 218;
  const mapRadiusPt = 168;
  const scalePtPerM = mapRadiusPt / Math.max(100, radiusM);
  const metersPerDegLat = 111320;
  const metersPerDegLng = 111320 * Math.cos((lat * Math.PI) / 180);

  const projectPoint = (ptLat, ptLng) => {
    const dxM = (ptLng - lng) * metersPerDegLng;
    const dyM = (ptLat - lat) * metersPerDegLat;
    return [
      clamp(mapCx + dxM * scalePtPerM, 34, 416),
      clamp(mapCy + dyM * scalePtPerM, 32, 404),
    ];
  };

  const cmds = [];
  // Card background
  cmds.push('0.97 0.98 0.99 rg 0 0 780 470 re f');

  // Top dark header bar
  cmds.push('0.08 0.12 0.20 rg 0 416 780 54 re f');
  cmds.push(`BT /F1 14 Tf 1 1 1 rg 22 446 Td (${escapePdfString(String(projectName).slice(0, 44))}) Tj ET`);
  cmds.push(
    `BT /F2 9.5 Tf 0.76 0.82 0.90 rg 22 429 Td (${escapePdfString(`${headline}  |  Center: ${lat.toFixed(5)}, ${lng.toFixed(5)}`)}) Tj ET`,
  );

  // Verdict badge in header
  const badgePalette =
    verdict === 'RISK'
      ? [0.85, 0.18, 0.20]
      : verdict === 'WATCH'
        ? [0.86, 0.50, 0.06]
        : verdict === 'GOOD'
          ? [0.09, 0.58, 0.36]
          : [0.24, 0.44, 0.76];
  cmds.push(`${badgePalette.join(' ')} rg 666 430 94 24 re f`);
  cmds.push(`BT /F1 10.5 Tf 1 1 1 rg 682 438 Td (${escapePdfString(`GEO: ${verdict}`)}) Tj ET`);

  // Radar viewport card
  cmds.push('1 1 1 rg 24 22 402 380 re f');
  cmds.push('0.84 0.87 0.92 RG 1 w 24 22 402 380 re S');

  // Crosshairs
  cmds.push('0.90 0.92 0.95 RG 0.7 w');
  cmds.push(`${mapCx} ${mapCy - mapRadiusPt - 6} m ${mapCx} ${mapCy + mapRadiusPt + 6} l S`);
  cmds.push(`${mapCx - mapRadiusPt - 6} ${mapCy} m ${mapCx + mapRadiusPt + 6} ${mapCy} l S`);

  // Concentric distance rings: 100m, 250m, 500m
  for (const ringM of [100, 250, 500]) {
    if (ringM > radiusM) continue;
    const rPt = ringM * scalePtPerM;
    cmds.push(ringM === 100 ? '0.88 0.74 0.74 RG 0.8 w' : '0.82 0.86 0.91 RG 0.8 w');
    cmds.push(`${pdfCircleCommands(mapCx, mapCy, rPt)} S`);
    cmds.push(`BT /F2 7.5 Tf 0.45 0.50 0.58 rg ${(mapCx + 4).toFixed(1)} ${(mapCy + rPt - 9).toFixed(1)} Td (${ringM}m) Tj ET`);
  }

  // Cardinal N marker
  cmds.push(`BT /F1 9.5 Tf 0.15 0.20 0.30 rg ${mapCx - 4} ${mapCy + mapRadiusPt + 8} Td (N) Tj ET`);

  // Plot nearby OSM features (polylines & points)
  const topFeatures = features.slice(0, 8);
  topFeatures.forEach((feat, idx) => {
    const rgb = CATEGORY_COLORS[feat.category] || [0.4, 0.45, 0.55];
    cmds.push(`${rgb.join(' ')} RG ${rgb.join(' ')} rg`);
    if (Array.isArray(feat.geometry) && feat.geometry.length >= 2) {
      cmds.push(feat.category === 'electric' ? '2.4 w' : '1.9 w');
      const pts = feat.geometry.map((g) => projectPoint(g.lat, g.lon ?? g.lng));
      cmds.push(`${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)} m`);
      for (let i = 1; i < pts.length; i++) {
        cmds.push(`${pts[i][0].toFixed(1)} ${pts[i][1].toFixed(1)} l`);
      }
      cmds.push('S');
    }

    const pinLat = feat.closestPoint?.lat ?? feat.geometry?.[0]?.lat;
    const pinLng = feat.closestPoint?.lng ?? feat.closestPoint?.lon ?? feat.geometry?.[0]?.lon;
    if (Number.isFinite(pinLat) && Number.isFinite(pinLng)) {
      const [px, py] = projectPoint(pinLat, pinLng);
      cmds.push(`${rgb.join(' ')} rg ${pdfCircleCommands(px, py, 7.5)} f`);
      cmds.push(`BT /F1 7.5 Tf 1 1 1 rg ${(px - 2.5).toFixed(1)} ${(py - 2.5).toFixed(1)} Td (${idx + 1}) Tj ET`);
    }
  });

  // Plot Site Boundary Polygon (or center parcel box)
  if (Array.isArray(sitePolygonCoords) && sitePolygonCoords.length >= 3) {
    const polyPts = sitePolygonCoords.map(([pLng, pLat]) => projectPoint(pLat, pLng));
    cmds.push('0.07 0.56 0.36 rg 0.05 0.38 0.24 RG 1.8 w');
    cmds.push(`${polyPts[0][0].toFixed(1)} ${polyPts[0][1].toFixed(1)} m`);
    for (let i = 1; i < polyPts.length; i++) {
      cmds.push(`${polyPts[i][0].toFixed(1)} ${polyPts[i][1].toFixed(1)} l`);
    }
    cmds.push('h B');
  } else {
    cmds.push(`0.07 0.56 0.36 rg ${pdfCircleCommands(mapCx, mapCy, 8)} f`);
    cmds.push(`1 1 1 RG 1.5 w ${pdfCircleCommands(mapCx, mapCy, 8)} S`);
  }
  cmds.push(`BT /F1 8 Tf 0.05 0.32 0.20 rg ${mapCx + 10} ${mapCy - 3} Td (SITE) Tj ET`);

  // Right-hand Findings & Legend Panel
  cmds.push('1 1 1 rg 440 22 318 380 re f');
  cmds.push('0.84 0.87 0.92 RG 1 w 440 22 318 380 re S');
  cmds.push('BT /F1 11 Tf 0.10 0.14 0.22 rg 454 380 Td (Detected Surroundings (500m)) Tj ET');
  cmds.push('0.88 0.90 0.94 RG 0.8 w 454 372 m 744 372 l S');

  if (topFeatures.length === 0) {
    cmds.push('BT /F1 10 Tf 0.09 0.54 0.34 rg 454 344 Td (No HV power lines, open drains, rail,) Tj ET');
    cmds.push('BT /F1 10 Tf 0.09 0.54 0.34 rg 454 328 Td (or industrial hazards mapped within 500m.) Tj ET');
  } else {
    let rowY = 348;
    topFeatures.slice(0, 7).forEach((feat, idx) => {
      const rgb = CATEGORY_COLORS[feat.category] || [0.4, 0.45, 0.55];
      cmds.push(`${rgb.join(' ')} rg ${pdfCircleCommands(463, rowY + 3, 7)} f`);
      cmds.push(`BT /F1 7.5 Tf 1 1 1 rg 460.5 ${(rowY + 0.5).toFixed(1)} Td (${idx + 1}) Tj ET`);

      const title = String(feat.label || feat.category).slice(0, 38);
      const meta = `${Math.round(feat.distanceM ?? 0)}m ${feat.direction || ''} ${feat.detail ? `- ${feat.detail}` : ''}`.trim().slice(0, 44);
      cmds.push(`BT /F1 9.2 Tf 0.12 0.16 0.24 rg 476 ${(rowY + 4).toFixed(1)} Td (${escapePdfString(title)}) Tj ET`);
      cmds.push(`BT /F2 8.2 Tf 0.38 0.44 0.52 rg 476 ${(rowY - 8).toFixed(1)} Td (${escapePdfString(meta)}) Tj ET`);
      rowY -= 42;
    });
  }

  cmds.push('BT /F2 7.5 Tf 0.48 0.53 0.60 rg 454 32 Td (Source: Gruha Parcel GIS + OpenStreetMap Overpass Geometry) Tj ET');

  const pdfBytes = buildMinimalVectorPdf({ width, height, streamCommands: cmds });
  let doc;
  let page;
  let pixmap;
  try {
    doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
    page = doc.loadPage(0);
    pixmap = page.toPixmap(mupdf.Matrix.scale(1.85, 1.85), mupdf.ColorSpace.DeviceRGB, false, true);
    const pngBytes = Buffer.from(pixmap.asPNG());
    return {
      bytes: pngBytes,
      mimeType: 'image/png',
      ext: 'png',
      width: pixmap.getWidth(),
      height: pixmap.getHeight(),
      pageNumber: 1,
      bboxNorm: [0, 0, 1000, 1000],
      method: 'geo_vector_render',
    };
  } finally {
    safeDestroy(pixmap);
    safeDestroy(page);
    safeDestroy(doc);
  }
}
