import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { MAX_DOWNLOAD_BYTES, normalizeImageForAnalysis } from './image-resize.js';
import { renderPdfToPages } from './pdf-pages.js';

const DEFAULT_PAGE_SIZE = 24;
const SKIP_DIRS = new Set(['node_modules', '.git', '.cache']);

const IMAGE_MIME_BY_EXT = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

function parseDirs(input) {
  if (Array.isArray(input)) {
    return input.map((entry) => String(entry).trim()).filter(Boolean).map((entry) => path.resolve(entry));
  }
  if (typeof input === 'string') {
    return input.split(';').map((entry) => entry.trim()).filter(Boolean).map((entry) => path.resolve(entry));
  }
  return [];
}

function deterministicUuid(key) {
  const hex = createHash('sha256').update(key).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function encodeOffsetToken(offset) {
  return Buffer.from(JSON.stringify({ offset })).toString('base64url');
}

function decodeOffsetToken(token) {
  if (!token) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(parsed.offset) || parsed.offset < 0) throw new Error();
    return parsed.offset;
  } catch {
    throw new Error('Invalid page token');
  }
}

function formatSizeKb(bytes) {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function deriveProjectName(rootDir, filePath) {
  const relativeDir = path.relative(rootDir, path.dirname(filePath));
  if (!relativeDir || relativeDir === '.') {
    return path.basename(rootDir) || 'Local plans';
  }
  const segments = relativeDir.split(path.sep).filter(Boolean);
  return segments[segments.length - 1] || path.basename(rootDir) || 'Local plans';
}

async function collectFiles(dir, results = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    console.error(`Unable to read directory ${dir}:`, error);
    return results;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(fullPath, results);
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Creates a catalog adapter over one or more local directories containing
 * floor-plan images and multi-page PDFs (expanded into per-page PNGs/JPEGs).
 */
export function createLocalCatalog({
  dirs = process.env.LOCAL_PLANS_DIRS || process.env.LOCAL_PLANS_DIR,
  cacheDir,
  pageSize = DEFAULT_PAGE_SIZE,
  maxPdfPages = Number(process.env.LOCAL_PDF_MAX_PAGES ?? 30),
  pdfScale = Number(process.env.LOCAL_PDF_SCALE ?? 1.5),
} = {}) {
  const roots = parseDirs(dirs);
  const idMap = new Map();
  let cachedItems = null;

  async function scan() {
    const nextItems = [];
    const nextMap = new Map();
    const seenIds = new Set();

    for (const rootDir of roots) {
      const files = await collectFiles(rootDir);
      for (const filePath of files) {
        const ext = path.extname(filePath).toLowerCase();
        const project = deriveProjectName(rootDir, filePath);
        const fileName = path.basename(filePath);
        const relativeFolder = path.relative(rootDir, path.dirname(filePath));

        if (IMAGE_MIME_BY_EXT.has(ext)) {
          let fileStat;
          try {
            fileStat = await stat(filePath);
          } catch {
            continue;
          }
          if (fileStat.size === 0 || fileStat.size > MAX_DOWNLOAD_BYTES) continue;
          const id = deterministicUuid(path.resolve(filePath));
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const mimeType = IMAGE_MIME_BY_EXT.get(ext);
          nextMap.set(id, { filePath, mimeType });
          nextItems.push({
            id,
            title: fileName,
            project,
            description: `Image · ${formatSizeKb(fileStat.size)}`,
            sourceFile: filePath,
            sourceType: 'image',
            pageNumber: null,
            imageUrl: `/v1/floor-plans/images/${id}`,
            mimeType,
          });
          continue;
        }

        if (ext === '.pdf') {
          const manifest = await renderPdfToPages(filePath, {
            ...(cacheDir ? { cacheDir } : {}),
            scale: pdfScale,
            maxPages: maxPdfPages,
          });
          for (const page of manifest.pages) {
            const id = deterministicUuid(`${path.resolve(filePath)}#page=${page.pageNumber}`);
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            nextMap.set(id, { filePath: page.filePath, mimeType: page.mimeType });
            const folderHint = relativeFolder ? ` · ${relativeFolder}` : '';
            nextItems.push({
              id,
              title: `${fileName} · Page ${page.pageNumber}/${manifest.pageCount}`,
              project,
              description: `PDF page ${page.pageNumber} of ${manifest.pageCount}${folderHint}`,
              sourceFile: filePath,
              sourceType: 'pdf-page',
              pageNumber: page.pageNumber,
              imageUrl: `/v1/floor-plans/images/${id}`,
              mimeType: page.mimeType,
            });
          }
        }
      }
    }

    nextItems.sort((a, b) => {
      const projectCmp = a.project.localeCompare(b.project);
      if (projectCmp !== 0) return projectCmp;
      const fileCmp = a.sourceFile.localeCompare(b.sourceFile);
      if (fileCmp !== 0) return fileCmp;
      return (a.pageNumber ?? 0) - (b.pageNumber ?? 0);
    });

    idMap.clear();
    for (const [id, source] of nextMap) idMap.set(id, source);
    cachedItems = nextItems;
    return nextItems;
  }

  const rootLabels = roots.map((dir) => path.basename(dir) || dir);

  return {
    configured: roots.length > 0,
    scope: roots.length ? `Local folders (${rootLabels.join(', ')})` : null,
    async list(pageToken) {
      if (!roots.length) return { items: [], nextPageToken: null, total: 0 };
      const offset = decodeOffsetToken(pageToken);
      const items = !pageToken || !cachedItems ? await scan() : cachedItems;
      const slice = items.slice(offset, offset + pageSize);
      const nextOffset = offset + slice.length;
      return {
        items: slice,
        nextPageToken: nextOffset < items.length ? encodeOffsetToken(nextOffset) : null,
        total: items.length,
      };
    },
    async getImage(id) {
      if (!cachedItems) await scan();
      const source = idMap.get(id);
      if (!source) return null;
      const rawBytes = await readFile(source.filePath);
      if (rawBytes.length > MAX_DOWNLOAD_BYTES) {
        throw new Error('Local floor-plan image exceeds 50 MiB download limit');
      }
      const { bytes, mimeType } = normalizeImageForAnalysis(rawBytes, source.mimeType);
      return { bytes, mimeType };
    },
  };
}
