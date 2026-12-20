import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { visualQualityLabel } from './analysis.js';
import { analyzeProjectImage } from './decisions.js';
import { MAX_DOWNLOAD_BYTES, normalizeImageForAnalysis } from './image-resize.js';

export function defaultOrigin() {
  return process.env.GRUHA_API_ORIGIN ?? 'https://beta.app.gruha.ai';
}
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const TIERS = ['gold', 'silver', 'copper', 'pre_launch'];
export const POLYGON_TIERS = ['gold', 'silver', 'copper'];
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const JOB_TTL_MS = 30 * 60 * 1000;
const LISTING_CACHE_TTL_MS = 30 * 60 * 1000;

export const PROJECT_CSV_HEADERS = [
  'project_id',
  'project_name',
  'tier',
  'image_id',
  'document_id',
  'image_type',
  'source',
  'content_type',
  'is_floor_plan',
  'is_floor_plan_prob',
  'clear_single_image',
  'clear_single_image_prob',
  'multiple_plans_combined',
  'multiple_plans_combined_prob',
  'poor_quality',
  'poor_quality_prob',
  'visual_quality_score',
  'visual_quality_label',
  'quality_verdict',
  'ops_category',
  'has_polygon',
  'input_tokens',
  'status',
  'error',
];

/**
 * Produces deterministic ops-ready quality and floor-plan bucket classifications
 * aligned with visualQualityLabel(score) (>= 1.5 Clear, >= 0.75 Partially readable, < 0.75 Unusable).
 */
export function classifyOpsVerdict({
  isFloorPlan,
  clearSingleImage,
  multiplePlansCombined,
  poorQuality,
  poorQualityProb = 0,
  visualQualityScore = 0,
}) {
  let qualityVerdict = 'NEEDS_REVIEW';
  if (poorQuality || poorQualityProb >= 0.5 || visualQualityScore < 0.75) {
    qualityVerdict = 'BAD_QUALITY';
  } else if (visualQualityScore >= 1.5 && poorQualityProb < 0.45) {
    qualityVerdict = 'GOOD_QUALITY';
  }

  let opsCategory;
  if (isFloorPlan === false) {
    opsCategory = 'NOT_FLOOR_PLAN';
  } else if (isFloorPlan === '' || isFloorPlan === null || isFloorPlan === undefined) {
    opsCategory = qualityVerdict;
  } else if (multiplePlansCombined) {
    opsCategory = 'FLOOR_PLAN_MULTIPLE_COMBINED';
  } else if (qualityVerdict === 'BAD_QUALITY') {
    opsCategory = 'FLOOR_PLAN_BAD_QUALITY';
  } else if (qualityVerdict === 'GOOD_QUALITY' && clearSingleImage) {
    opsCategory = 'FLOOR_PLAN_GOOD_SINGLE';
  } else {
    opsCategory = 'FLOOR_PLAN_NEEDS_REVIEW';
  }

  return { qualityVerdict, opsCategory };
}

export function resolveLiveCookie(configuredCookie) {
  if (configuredCookie !== undefined) {
    return configuredCookie;
  }
  const envPath = path.resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    try {
      const parsed = dotenv.parse(readFileSync(envPath, 'utf8'));
      if (parsed.GRUHA_SESSION_COOKIE !== undefined) {
        return parsed.GRUHA_SESSION_COOKIE;
      }
    } catch {
      // Fall back to process.env below.
    }
  }
  return process.env.GRUHA_SESSION_COOKIE;
}

export function buildGruhaHeaders(extra = {}, cookie = process.env.GRUHA_SESSION_COOKIE) {
  const headers = { ...extra };
  if (typeof cookie === 'string' && cookie.trim()) {
    headers.Cookie = cookie.trim();
  }
  return headers;
}

/** Parses an RFC/IETF RateLimit header such as `limit=1200, remaining=1198, reset=3598`. */
export function parseRateLimitHeader(headerValue) {
  if (!headerValue) return null;
  const text = String(headerValue);
  const extractNum = (key) => {
    const match = text.match(new RegExp(`\\b${key}\\s*=\\s*(\\d+)`, 'i'));
    return match ? Number(match[1]) : null;
  };
  const limit = extractNum('limit');
  const remaining = extractNum('remaining');
  const resetSeconds = extractNum('reset') ?? 0;
  if (limit === null || remaining === null) return null;
  return { limit, remaining, resetSeconds };
}

export function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Formats a single project-image analysis record as a CSV row (no trailing newline). */
export function formatProjectAnalysisRow(row) {
  return [
    row.projectId,
    row.projectName,
    row.tier,
    row.imageId,
    row.documentId,
    row.imageType,
    row.source,
    row.mimeType,
    row.isFloorPlan ?? '',
    row.isFloorPlanProb ?? '',
    row.clearSingleImage,
    row.clearSingleImageProb,
    row.multiplePlansCombined,
    row.multiplePlansCombinedProb,
    row.poorQuality,
    row.poorQualityProb,
    row.visualQualityScore,
    row.visualQualityLabel,
    row.qualityVerdict ?? '',
    row.opsCategory ?? '',
    row.hasPolygon ?? '',
    row.inputTokens,
    row.status,
    row.error,
  ]
    .map(escapeCsvCell)
    .join(',');
}

/** Formats an array of project-image analysis records as an RFC-4180 CSV document. */
export function formatProjectAnalysisCsv(rows) {
  const lines = [PROJECT_CSV_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(formatProjectAnalysisRow(row));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** Parses an RFC-4180 CSV string into a 2D array of string cells. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ''));
}

function toBoolean(value) {
  return String(value).toLowerCase() === 'true';
}

function toNumberOrZero(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Loads previously completed (project_id, image_id) keys and rows from an existing
 * projects-analysis or polygon-floor-plans CSV so resume runs skip already-scored images
 * and completed empty projects while retrying failures.
 */
export async function loadCompletedKeysFromCsv(csvPath) {
  if (!csvPath || !existsSync(csvPath)) {
    return {
      exists: false,
      needsHeaderUpgrade: false,
      completedKeys: new Set(),
      completedProjectIds: new Set(),
      skippedNoPolygonProjectIds: new Set(),
      noFloorPlanProjectIds: new Set(),
      existingRows: [],
      existingCsvRows: [],
      endsWithNewline: true,
    };
  }
  const raw = await readFile(csvPath, 'utf8');
  if (!raw.trim()) {
    return {
      exists: false,
      needsHeaderUpgrade: false,
      completedKeys: new Set(),
      completedProjectIds: new Set(),
      skippedNoPolygonProjectIds: new Set(),
      noFloorPlanProjectIds: new Set(),
      existingRows: [],
      existingCsvRows: [],
      endsWithNewline: true,
    };
  }

  const parsed = parseCsv(raw);
  if (parsed.length === 0) {
    return {
      exists: false,
      needsHeaderUpgrade: false,
      completedKeys: new Set(),
      completedProjectIds: new Set(),
      skippedNoPolygonProjectIds: new Set(),
      noFloorPlanProjectIds: new Set(),
      existingRows: [],
      existingCsvRows: [],
      endsWithNewline: true,
    };
  }

  const headers = parsed[0].map((h) => h.trim());
  const needsHeaderUpgrade = headers.join(',') !== PROJECT_CSV_HEADERS.join(',');
  const indexOf = new Map(headers.map((name, idx) => [name, idx]));
  const get = (row, name) => {
    const idx = indexOf.get(name);
    return idx === undefined ? '' : row[idx] ?? '';
  };

  const completedKeys = new Set();
  const sentinelKeys = new Set();
  const existingRows = [];
  const existingCsvRows = [];
  const skippedNoPolygonProjectIds = new Set();
  const noFloorPlanProjectIds = new Set();
  const projectStats = new Map();
  let lastProjectId = null;

  for (let i = 1; i < parsed.length; i++) {
    const cells = parsed[i];
    const projectId = get(cells, 'project_id').trim();
    const imageId = get(cells, 'image_id').trim();
    const status = get(cells, 'status').trim();
    if (!projectId) continue;
    lastProjectId = projectId;

    let stats = projectStats.get(projectId);
    if (!stats) {
      stats = { okCount: 0, failCount: 0, doneEmptyCount: 0 };
      projectStats.set(projectId, stats);
    }

    const rawHasPolygon = get(cells, 'has_polygon').trim();
    const hasPolygon = rawHasPolygon === '' ? '' : toBoolean(rawHasPolygon);

    if (status === 'skipped_no_polygon' || status === 'no_floor_plans' || status === 'no_images') {
      stats.doneEmptyCount++;
      if (status === 'skipped_no_polygon') skippedNoPolygonProjectIds.add(projectId);
      if (status === 'no_floor_plans' || status === 'no_images') noFloorPlanProjectIds.add(projectId);
      const sentinelKey = `${projectId}:${status}`;
      if (!sentinelKeys.has(sentinelKey)) {
        sentinelKeys.add(sentinelKey);
        existingCsvRows.push({
          projectId,
          projectName: get(cells, 'project_name'),
          tier: get(cells, 'tier'),
          imageId: '',
          documentId: get(cells, 'document_id'),
          imageType: get(cells, 'image_type'),
          source: get(cells, 'source'),
          mimeType: get(cells, 'content_type'),
          isFloorPlan: '',
          isFloorPlanProb: '',
          clearSingleImage: '',
          clearSingleImageProb: '',
          multiplePlansCombined: '',
          multiplePlansCombinedProb: '',
          poorQuality: '',
          poorQualityProb: '',
          visualQualityScore: '',
          visualQualityLabel: '',
          qualityVerdict: '',
          opsCategory: '',
          hasPolygon,
          inputTokens: '',
          status,
          error: get(cells, 'error'),
        });
      }
      continue;
    }

    if (status !== 'ok') {
      stats.failCount++;
      continue;
    }

    stats.okCount++;
    if (!imageId) continue;

    const key = `${projectId}:${imageId}`;
    if (completedKeys.has(key)) continue;
    completedKeys.add(key);

    const rawFloorPlan = get(cells, 'is_floor_plan').trim();
    const rawFloorPlanProb = get(cells, 'is_floor_plan_prob').trim();
    const isFloorPlan = rawFloorPlan === '' ? null : toBoolean(rawFloorPlan);
    const isFloorPlanProb = rawFloorPlanProb === '' ? null : toNumberOrZero(rawFloorPlanProb);
    const clearSingleImage = toBoolean(get(cells, 'clear_single_image'));
    const multiplePlansCombined = toBoolean(get(cells, 'multiple_plans_combined'));
    const poorQuality = toBoolean(get(cells, 'poor_quality'));
    const poorQualityProb = toNumberOrZero(get(cells, 'poor_quality_prob'));
    const rawQualityScore = get(cells, 'visual_quality_score').trim();
    const visualQualityScore = toNumberOrZero(rawQualityScore);
    const derived = classifyOpsVerdict({
      isFloorPlan,
      clearSingleImage,
      multiplePlansCombined,
      poorQuality,
      poorQualityProb,
      visualQualityScore,
    });
    const row = {
      projectId,
      projectName: get(cells, 'project_name'),
      tier: get(cells, 'tier'),
      imageId,
      documentId: get(cells, 'document_id'),
      imageType: get(cells, 'image_type'),
      source: get(cells, 'source'),
      mimeType: get(cells, 'content_type'),
      isFloorPlan,
      isFloorPlanProb,
      clearSingleImage,
      clearSingleImageProb: toNumberOrZero(get(cells, 'clear_single_image_prob')),
      multiplePlansCombined,
      multiplePlansCombinedProb: toNumberOrZero(get(cells, 'multiple_plans_combined_prob')),
      poorQuality,
      poorQualityProb,
      visualQualityScore,
      visualQualityLabel: get(cells, 'visual_quality_label').trim() || visualQualityLabel(visualQualityScore),
      qualityVerdict: rawQualityScore !== '' ? derived.qualityVerdict : get(cells, 'quality_verdict').trim() || derived.qualityVerdict,
      opsCategory: rawQualityScore !== '' ? derived.opsCategory : get(cells, 'ops_category').trim() || derived.opsCategory,
      hasPolygon,
      inputTokens: toNumberOrZero(get(cells, 'input_tokens')),
      imageUrl: `/v1/projects/images/${encodeURIComponent(imageId)}`,
      status: 'ok',
      error: '',
      resumed: true,
    };
    existingRows.push(row);
    existingCsvRows.push(row);
  }

  const completedProjectIds = new Set();
  const projectOkCounts = new Map();
  for (const [projectId, stats] of projectStats) {
    if (stats.okCount > 0) projectOkCounts.set(projectId, stats.okCount);
    if (stats.failCount === 0 && (stats.doneEmptyCount > 0 || (stats.okCount > 0 && projectId !== lastProjectId))) {
      completedProjectIds.add(projectId);
    }
  }

  return {
    exists: true,
    needsHeaderUpgrade,
    completedKeys,
    completedProjectIds,
    projectOkCounts,
    skippedNoPolygonProjectIds,
    noFloorPlanProjectIds,
    existingRows,
    existingCsvRows,
    endsWithNewline: raw.endsWith('\n') || raw.endsWith('\r'),
  };
}

/**
 * Loads a custom list of projects from a JSON or CSV export (e.g., all 1,120 DB project IDs).
 */
export async function loadProjectListFromFile(filePath) {
  const resolved = path.resolve(filePath);
  const raw = await readFile(resolved, 'utf8');
  const seen = new Set();
  const projects = [];

  const pushProject = (projectId, projectName = '', tier = '', slug = '') => {
    const cleanId = String(projectId ?? '').trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    projects.push({
      projectId: cleanId,
      projectName: String(projectName || cleanId).trim(),
      tier: String(tier || '').trim(),
      slug: String(slug || '').trim(),
    });
  };

  if (resolved.toLowerCase().endsWith('.json')) {
    const payload = JSON.parse(raw);
    const extractFromArray = (items, defaultTier = '') => {
      for (const item of items) {
        if (typeof item === 'string') {
          pushProject(item, item, defaultTier);
        } else if (item && typeof item === 'object') {
          pushProject(
            item.project_id ?? item.projectId ?? item.id,
            item.marketing_name ?? item.project_name ?? item.projectName ?? item.name,
            item.tier ?? defaultTier,
            item.slug ?? '',
          );
        }
      }
    };

    if (Array.isArray(payload)) {
      extractFromArray(payload);
    } else if (payload && typeof payload === 'object') {
      if (Array.isArray(payload.projects)) extractFromArray(payload.projects);
      for (const tier of TIERS) {
        if (Array.isArray(payload[tier])) extractFromArray(payload[tier], tier);
      }
    }
    return projects;
  }

  const parsed = parseCsv(raw);
  if (parsed.length === 0) return projects;
  const headers = parsed[0].map((h) => h.trim().toLowerCase());
  const idIdx = headers.findIndex((h) => h === 'project_id' || h === 'projectid' || h === 'id');
  if (idIdx === -1) {
    for (const row of parsed) {
      if (row[0]) pushProject(row[0]);
    }
    return projects;
  }
  const nameIdx = headers.findIndex((h) => h === 'marketing_name' || h === 'project_name' || h === 'projectname' || h === 'name');
  const tierIdx = headers.findIndex((h) => h === 'tier');
  const slugIdx = headers.findIndex((h) => h === 'slug');
  for (let i = 1; i < parsed.length; i++) {
    const row = parsed[i];
    pushProject(
      row[idIdx],
      nameIdx >= 0 ? row[nameIdx] : '',
      tierIdx >= 0 ? row[tierIdx] : '',
      slugIdx >= 0 ? row[slugIdx] : '',
    );
  }
  return projects;
}

/** Lists existing projects-analysis CSV reports inside reportsDir, newest first. */
export async function listProjectReportCsvs(reportsDir = path.resolve(process.cwd(), 'reports')) {
  if (!existsSync(reportsDir)) return [];
  const entries = await readdir(reportsDir, { withFileTypes: true });
  const reports = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.csv')) continue;
    if (entry.name.startsWith('rera-files-') || entry.name.startsWith('agent-intelligence-')) continue;
    const fullPath = path.join(reportsDir, entry.name);
    if (!entry.name.startsWith('projects-analysis-') && !entry.name.startsWith('polygon-floor-plans-')) {
      const head = await readFile(fullPath, 'utf8').catch(() => '');
      const firstLine = head.split(/\r?\n/, 1)[0] ?? '';
      if (!firstLine.startsWith('project_id,project_name') || firstLine.includes(',rera_category,') || firstLine.includes(',category_group,document_type,')) continue;
    }
    const info = await stat(fullPath);
    reports.push({
      fileName: entry.name,
      sizeBytes: info.size,
      updatedAt: info.mtime.toISOString(),
      mtimeMs: info.mtimeMs,
    });
  }
  reports.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return reports.map(({ fileName, sizeBytes, updatedAt }) => ({ fileName, sizeBytes, updatedAt }));
}

const DEFAULT_429_DELAYS_MS = [3000, 6000, 12000, 24000, 45000];
const MAX_RETRYABLE_429_WAIT_MS = 120_000;

export function parseRetryAfterMs(headerValue) {
  if (!headerValue) return 0;
  const trimmed = String(headerValue).trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, targetMs - Date.now());
  }
  return 0;
}

export async function withRetries(fn, { onRetry, retryDelays429Ms = DEFAULT_429_DELAYS_MS } = {}) {
  let attempt429 = 0;
  let attempt5xx = 0;
  while (true) {
    try {
      return await fn();
    } catch (error) {
      const status = Number(error?.status ?? error?.statusCode ?? error?.code);
      if (status === 429) {
        if ((error.retryAfterMs ?? 0) > MAX_RETRYABLE_429_WAIT_MS) {
          const waitSec = Math.ceil(error.retryAfterMs / 1000);
          const rateError = makeHttpError(
            `Gruha hourly rate limit reached (Retry-After: ${waitSec}s). Set GRUHA_SESSION_COOKIE in .env or wait for reset and resume.`,
            429,
            error.retryAfterMs,
          );
          rateError.isLongRateLimit = true;
          throw rateError;
        }
        if (attempt429 >= retryDelays429Ms.length) throw error;
        const delayMs = Math.min(MAX_RETRYABLE_429_WAIT_MS, Math.max(retryDelays429Ms[attempt429], error.retryAfterMs ?? 0));
        attempt429++;
        onRetry?.({ attempt: attempt429, delayMs, status });
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      if (RETRYABLE_STATUSES.has(status)) {
        if (attempt5xx >= 2) throw error;
        const delayMs = 300 * 2 ** attempt5xx;
        attempt5xx++;
        onRetry?.({ attempt: attempt5xx, delayMs, status });
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
}

export function makeHttpError(message, status, retryAfterMs = 0) {
  const error = new Error(message);
  error.status = status;
  if (retryAfterMs > 0) error.retryAfterMs = retryAfterMs;
  return error;
}

export function extractErrorDetails(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.code) || null;
  let message = error?.error?.error?.message ?? error?.error?.message ?? '';
  if (!message && typeof error?.body === 'string') {
    try {
      const parsed = JSON.parse(error.body);
      message = parsed?.error?.message ?? parsed?.message ?? '';
    } catch {
      // Fall back to error.message below.
    }
  }
  if (!message) message = error?.message || String(error);
  const isLongRateLimit = status === 429 && Boolean(error?.isLongRateLimit || (error?.retryAfterMs ?? 0) > MAX_RETRYABLE_429_WAIT_MS);
  return {
    status,
    message: String(message).trim(),
    isFatalBillingOrAuth: status === 402 || status === 401,
    isFatalRateLimit: isLongRateLimit,
  };
}

/**
 * Fetches public projects from the Gruha listing endpoint by paginating each tier
 * (?tier=<tier>&page=<p>&pageSize=50) until meta.has_more === false or maxNeeded is reached.
 */
export async function fetchGruhaProjects({
  origin = defaultOrigin(),
  pageSize = 50,
  tiers = TIERS,
  maxNeeded = Infinity,
  requestDelayMs = 300,
  cookie,
  fetchImpl = fetch,
  listingCacheDir = fetchImpl === fetch ? path.resolve(process.cwd(), '.cache') : null,
  listingCacheTtlMs = LISTING_CACHE_TTL_MS,
  onPage,
  onRetry,
} = {}) {
  const root = new URL(origin);
  const activeCookie = resolveLiveCookie(cookie);
  const cacheFile = listingCacheDir && maxNeeded === Infinity
    ? path.join(
      listingCacheDir,
      `gruha-listing-${root.host.replace(/[^a-zA-Z0-9._-]/g, '_')}-${tiers.join('_')}.json`,
    )
    : null;

  if (cacheFile && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (
        cached
        && typeof cached.fetchedAt === 'number'
        && Date.now() - cached.fetchedAt <= listingCacheTtlMs
        && Array.isArray(cached.projects)
      ) {
        onPage?.({ tier: 'cache', page: 1, totalPages: 1, fetchedCount: cached.projects.length, fromCache: true });
        return { projects: cached.projects, meta: cached.meta ?? null, fromCache: true };
      }
    } catch {
      // Cache read/parse failure is non-fatal; fetch fresh below.
    }
  }

  const seen = new Set();
  const projects = [];
  let counts = null;

  for (const tier of tiers) {
    if (projects.length >= maxNeeded) break;
    let page = 1;
    let hasMore = true;

    while (hasMore && projects.length < maxNeeded) {
      const url = new URL('/api/public/projects/listing', root);
      url.searchParams.set('tier', tier);
      url.searchParams.set('page', String(page));
      url.searchParams.set('pageSize', String(pageSize));

      const payload = await withRetries(
        async () => {
          const response = await fetchImpl(url, { headers: buildGruhaHeaders({ accept: 'application/json' }, activeCookie) });
          if (!response.ok) {
            const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers?.get?.('retry-after')) : 0;
            throw makeHttpError(`Gruha projects listing API returned HTTP ${response.status}`, response.status, retryAfterMs);
          }
          return response.json();
        },
        { onRetry: (info) => onRetry?.({ ...info, context: `listing tier=${tier} page=${page}` }) },
      );

      counts = payload.meta?.counts ?? payload.meta ?? counts;
      const entries = Array.isArray(payload.items)
        ? payload.items
        : Array.isArray(payload[tier])
          ? payload[tier]
          : [];

      for (const item of entries) {
        const projectId = item?.project_id;
        if (!projectId || seen.has(projectId)) continue;
        seen.add(projectId);
        projects.push({
          projectId,
          projectName: item.marketing_name ?? item.project_name ?? projectId,
          tier,
          slug: item.slug ?? '',
          hasPolygon: typeof item.has_polygon === 'boolean' ? item.has_polygon : null,
        });
        if (projects.length >= maxNeeded) break;
      }

      const totalPages = Number(payload.meta?.total_pages ?? 500);
      onPage?.({ tier, page, totalPages, fetchedCount: projects.length });
      hasMore = payload.meta?.has_more === true && entries.length > 0 && page < totalPages;
      page++;
      if (hasMore && projects.length < maxNeeded && requestDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, requestDelayMs));
      }
    }
  }

  if (cacheFile && projects.length > 0) {
    try {
      await mkdir(path.dirname(cacheFile), { recursive: true });
      await writeFile(cacheFile, JSON.stringify({ fetchedAt: Date.now(), meta: counts, projects }), 'utf8');
    } catch {
      // Cache write failure is non-fatal.
    }
  }

  return {
    projects,
    meta: counts,
    fromCache: false,
  };
}

/**
 * Fetches one Gruha project detail record and extracts supported image entries from
 * project.project_images, project.floor_plan_images, and unit_types[].floor_plan_media.
 */
export async function fetchGruhaProjectImages(
  projectId,
  {
    origin = defaultOrigin(),
    tier = '',
    fallbackName = '',
    floorPlansOnly = false,
    cookie,
    fetchImpl = fetch,
  } = {},
) {
  const root = new URL(origin);
  const activeCookie = resolveLiveCookie(cookie);
  const url = new URL(`/api/public/projects/${encodeURIComponent(projectId)}`, root);
  url.searchParams.set('unit_limit', '50');
  url.searchParams.set('unit_offset', '0');

  const response = await fetchImpl(url, { headers: buildGruhaHeaders({ accept: 'application/json' }, activeCookie) });
  if (!response.ok) {
    const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers?.get?.('retry-after')) : 0;
    throw makeHttpError(`Gruha project detail API returned HTTP ${response.status}`, response.status, retryAfterMs);
  }
  const rateLimit = parseRateLimitHeader(response.headers?.get?.('ratelimit'));
  const detail = await response.json();
  const projectName = detail.project?.marketing_name ?? detail.project?.project_name ?? fallbackName ?? projectId;
  const hasPolygon = typeof detail.meta?.has_polygon === 'boolean'
    ? detail.meta.has_polygon
    : typeof detail.project?.has_polygon === 'boolean'
      ? detail.project.has_polygon
      : null;

  const seen = new Set();
  const images = [];
  let skippedNonImages = 0;

  const collectImage = ({ imageId, documentId = '', rawUrl, mimeType, imageType, source }) => {
    if (!mimeType) return;
    if (!IMAGE_TYPES.has(mimeType)) {
      skippedNonImages++;
      return;
    }
    if (!imageId || !rawUrl || seen.has(imageId)) return;

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, root);
    } catch {
      return;
    }
    if (parsedUrl.origin !== root.origin || parsedUrl.pathname !== '/api/public/images') return;

    seen.add(imageId);
    images.push({
      projectId,
      projectName,
      tier,
      imageId,
      documentId,
      imageType: imageType ?? 'unknown',
      source: source ?? '',
      mimeType,
      sourceUrl: parsedUrl,
    });
  };

  for (const img of detail.project?.project_images ?? detail.project_images ?? []) {
    if (!img || typeof img !== 'object') continue;
    if (floorPlansOnly && !/floor_plan/i.test(String(img.image_type ?? ''))) continue;
    collectImage({
      imageId: img.project_image_id ?? img.document_id,
      documentId: img.document_id ?? '',
      rawUrl: img.signed_url ?? img.presigned_url ?? img.signedUrl,
      mimeType: img.content_type,
      imageType: img.image_type ?? 'unknown',
      source: img.source ?? 'project_images',
    });
  }

  for (const img of detail.project?.floor_plan_images ?? detail.floor_plan_images ?? []) {
    if (!img || typeof img !== 'object') continue;
    collectImage({
      imageId: img.project_image_id ?? img.document_id,
      documentId: img.document_id ?? '',
      rawUrl: img.signed_url ?? img.presigned_url ?? img.signedUrl,
      mimeType: img.content_type,
      imageType: img.image_type ?? 'floor_plan',
      source: img.source ?? 'floor_plan_images',
    });
  }

  for (const unit of detail.unit_types ?? []) {
    const media = unit?.floor_plan_media;
    if (!media || typeof media !== 'object') continue;
    collectImage({
      imageId: media.floor_plan_image_id,
      documentId: media.floor_plan_document_id ?? '',
      rawUrl: media.floor_plan_image_signed_url ?? media.floor_plan_image_url,
      mimeType: media.floor_plan_image_content_type ?? 'image/png',
      imageType: 'unit_floor_plan',
      source: 'unit_types',
    });
  }

  return { projectName, hasPolygon, images, skippedNonImages, rateLimit };
}

function computeProjectSummary(job) {
  const floorPlanProjectIds = new Set();
  const goodFloorPlanProjectIds = new Set();
  const resultProjectIds = new Set();

  for (const row of job.results) {
    if (!row.projectId) continue;
    resultProjectIds.add(row.projectId);
    if (row.isFloorPlan === true) {
      floorPlanProjectIds.add(row.projectId);
      if (row.opsCategory === 'FLOOR_PLAN_GOOD_SINGLE') {
        goodFloorPlanProjectIds.add(row.projectId);
      }
    }
  }

  const noFloorPlanIds = new Set(job.noFloorPlanProjectIds);
  for (const projectId of resultProjectIds) {
    if (!floorPlanProjectIds.has(projectId) && (job.status !== 'running' || projectId !== job.currentProjectId)) {
      noFloorPlanIds.add(projectId);
    }
  }

  return {
    projectsWithGoodFloorPlans: goodFloorPlanProjectIds.size,
    projectsWithFloorPlans: floorPlanProjectIds.size,
    projectsWithOnlyNonGoodFloorPlans: Math.max(0, floorPlanProjectIds.size - goodFloorPlanProjectIds.size),
    projectsWithNoFloorPlans: noFloorPlanIds.size,
    projectsSkippedNoPolygon: job.projectsSkippedNoPolygon,
  };
}

/**
 * Coordinates project-by-project Gruha image discovery, Gemini Decisions scoring,
 * incremental CSV persistence, and image preview proxying.
 */
export function createProjectsAnalyzer({
  origin = defaultOrigin(),
  client,
  fetchImpl = fetch,
  analyze = analyzeProjectImage,
  reportsDir = path.resolve(process.cwd(), 'reports'),
  concurrency = 4,
  requestDelayMs = 300,
  cookie,
  verbose = true,
} = {}) {
  const root = new URL(origin);
  const jobs = new Map();
  const imageRegistry = new Map();
  const log = (message) => {
    if (verbose) console.log(`[projects] ${message}`);
  };
  const logError = (message) => {
    if (verbose) console.error(`[projects] ${message}`);
  };

  function prune() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
    }
  }

  async function downloadProtectedImage(entry, activeCookie, allowRefresh = true) {
    const response = await fetchImpl(entry.url, {
      headers: buildGruhaHeaders(
        {
          origin: root.origin,
          referer: `${root.origin}/`,
          accept: entry.mimeType,
        },
        activeCookie,
      ),
    });
    if (response.status === 403 && allowRefresh && entry.projectId) {
      const refreshed = await fetchGruhaProjectImages(entry.projectId, {
        origin,
        floorPlansOnly: entry.floorPlansOnly ?? false,
        cookie: activeCookie,
        fetchImpl,
      });
      for (const item of refreshed.images) {
        imageRegistry.set(item.imageId, {
          url: item.sourceUrl,
          mimeType: item.mimeType,
          projectId: item.projectId,
          floorPlansOnly: entry.floorPlansOnly ?? false,
        });
      }
      const nextEntry = imageRegistry.get(entry.imageId);
      if (!nextEntry) throw makeHttpError('Gruha image URL expired and could not be refreshed', 404);
      return downloadProtectedImage({ ...nextEntry, imageId: entry.imageId }, activeCookie, false);
    }
    if (!response.ok) {
      const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers?.get?.('retry-after')) : 0;
      throw makeHttpError(`Gruha image API returned HTTP ${response.status}`, response.status, retryAfterMs);
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (contentLength > MAX_DOWNLOAD_BYTES) throw new Error('Gruha image exceeds 50 MiB download limit');
    const rawBytes = Buffer.from(await response.arrayBuffer());
    if (rawBytes.length > MAX_DOWNLOAD_BYTES) throw new Error('Gruha image exceeds 50 MiB download limit');
    const rawMimeType = response.headers.get('content-type')?.split(';')[0] ?? entry.mimeType;
    if (!IMAGE_TYPES.has(rawMimeType)) throw new Error('Gruha image has an unsupported MIME type');
    const { bytes, mimeType } = normalizeImageForAnalysis(rawBytes, rawMimeType);
    return { bytes, mimeType };
  }

  function snapshot(job, since) {
    return {
      id: job.id,
      status: job.status,
      mode: job.onlyWithPolygon && job.floorPlansOnly ? 'polygon_floor_plans' : 'all_projects',
      onlyWithPolygon: job.onlyWithPolygon,
      floorPlansOnly: job.floorPlansOnly,
      projectsTotal: job.projectsTotal,
      projectsCompleted: job.projectsCompleted,
      projectsSkippedCached: job.projectsSkippedCached,
      projectsSkippedNoPolygon: job.projectsSkippedNoPolygon,
      projectsFailed: job.projectsFailed,
      currentProjectId: job.currentProjectId,
      currentProjectName: job.currentProjectName,
      imagesDiscovered: job.imagesDiscovered,
      imagesScanned: job.imagesScanned,
      imagesSkippedCached: job.imagesSkippedCached,
      imagesFailed: job.imagesFailed,
      skippedNonImages: job.skippedNonImages,
      evaluated: job.results.length,
      totalInputTokens: job.totalInputTokens,
      projectSummary: computeProjectSummary(job),
      csvFileName: job.csvFileName,
      csvPath: job.csvPath,
      resumedFromCsv: job.resumedFromCsv,
      listingMeta: job.listingMeta,
      results: since === undefined ? [...job.results] : job.results.slice(since),
      error: job.error,
    };
  }

  async function run(job, { maxProjects, offset = 0, tiers, resumeCsvPath, inputProjects, onlyWithPolygon = false, floorPlansOnly = false }) {
    const activeCookie = resolveLiveCookie(cookie);
    let appendChain = Promise.resolve();
    const queueCsvRow = (row) => {
      job.csvRows.push(row);
      appendChain = appendChain.then(() => appendFile(job.csvPath, `${formatProjectAnalysisRow(row)}\r\n`, 'utf8'));
      return appendChain;
    };

    try {
      log(`Starting job ${job.id.slice(0, 8)} (${onlyWithPolygon ? 'polygon-floor-plans' : 'all-projects'}) -> ${job.csvPath}${resumeCsvPath ? ' (resume mode)' : ''}`);
      await mkdir(path.dirname(job.csvPath), { recursive: true });
      let completedKeys = new Set();
      let completedProjectIds = new Set();
      let projectOkCounts = new Map();
      if (resumeCsvPath) {
        const checkpoint = await loadCompletedKeysFromCsv(job.csvPath);
        if (checkpoint.exists) {
          completedKeys = checkpoint.completedKeys;
          completedProjectIds = checkpoint.completedProjectIds;
          projectOkCounts = checkpoint.projectOkCounts;
          for (const id of checkpoint.noFloorPlanProjectIds) job.noFloorPlanProjectIds.add(id);
          for (const id of checkpoint.skippedNoPolygonProjectIds) job.skippedNoPolygonProjectIds.add(id);
          job.results.push(...checkpoint.existingRows);
          job.csvRows.push(...checkpoint.existingCsvRows);
          if (checkpoint.needsHeaderUpgrade) {
            await writeFile(job.csvPath, formatProjectAnalysisCsv(checkpoint.existingCsvRows), 'utf8');
            log(`Upgraded checkpoint CSV schema (${completedKeys.size} existing rows preserved)`);
          } else if (!checkpoint.endsWithNewline) {
            await appendFile(job.csvPath, '\r\n', 'utf8');
          }
          log(`Loaded ${completedKeys.size} completed images (${completedProjectIds.size} finished projects) from checkpoint ${job.csvFileName}`);
        } else {
          await writeFile(job.csvPath, `${PROJECT_CSV_HEADERS.join(',')}\r\n`, 'utf8');
        }
      } else {
        await writeFile(job.csvPath, `${PROJECT_CSV_HEADERS.join(',')}\r\n`, 'utf8');
      }

      const logRateLimitRetry = ({ attempt, delayMs, status, context }) => {
        if (status === 429) {
          log(`Rate limited (HTTP 429) on ${context} — waiting ${(delayMs / 1000).toFixed(1)}s before retry #${attempt}...`);
        }
      };

      let projects;
      let meta = null;
      if (Array.isArray(inputProjects)) {
        projects = inputProjects;
      } else {
        const maxNeeded = Number.isSafeInteger(maxProjects) && maxProjects > 0 && !onlyWithPolygon
          ? offset + maxProjects
          : Infinity;
        const listed = await fetchGruhaProjects({
          origin,
          tiers,
          maxNeeded,
          requestDelayMs,
          cookie: activeCookie,
          fetchImpl,
          onPage: ({ tier, page, totalPages, fetchedCount, fromCache }) => {
            if (fromCache) {
              log(`Loaded ${fetchedCount} projects from local listing cache`);
            } else {
              log(`Listing tier=${tier} page=${page}/${totalPages} (${fetchedCount} projects collected)`);
            }
          },
          onRetry: logRateLimitRetry,
        });
        projects = listed.projects;
        meta = listed.meta;
      }
      job.listingMeta = meta;

      if (onlyWithPolygon) {
        const eligible = [];
        for (const project of projects) {
          if (project.hasPolygon === false) {
            job.projectsSkippedNoPolygon++;
          } else {
            eligible.push(project);
          }
        }
        log(`Filtered to ${eligible.length} polygon-eligible projects (${job.projectsSkippedNoPolygon} skipped with has_polygon=false)`);
        projects = eligible;
      }

      const fromOffset = offset > 0 ? projects.slice(offset) : projects;
      const selected = Number.isSafeInteger(maxProjects) && maxProjects > 0
        ? fromOffset.slice(0, maxProjects)
        : fromOffset;
      job.projectsTotal = selected.length;
      log(`Ready to process ${job.projectsTotal} projects (concurrency=${concurrency}, floorPlansOnly=${floorPlansOnly}, cookie=${activeCookie?.trim() ? 'configured' : 'none'})`);

      let detailFetches = 0;
      for (let projectIndex = 0; projectIndex < selected.length; projectIndex++) {
        const project = selected[projectIndex];
        if (job.cancelled || job.fatalError) break;
        job.currentProjectId = project.projectId;
        job.currentProjectName = project.projectName;

        if (completedProjectIds.has(project.projectId)) {
          if (job.skippedNoPolygonProjectIds.has(project.projectId)) {
            job.projectsSkippedNoPolygon++;
          }
          const cachedOk = projectOkCounts.get(project.projectId) ?? 0;
          job.imagesDiscovered += cachedOk;
          job.imagesScanned += cachedOk;
          job.imagesSkippedCached += cachedOk;
          job.projectsSkippedCached++;
          job.projectsCompleted++;
          log(`[Project ${projectIndex + 1}/${job.projectsTotal}] ${project.projectName} (${project.projectId}) — skipped (already completed in CSV, 0 API calls)`);
          continue;
        }

        if (detailFetches > 0 && requestDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, requestDelayMs));
        }
        detailFetches++;

        let detail;
        try {
          detail = await withRetries(
            () => fetchGruhaProjectImages(project.projectId, {
              origin,
              tier: project.tier,
              fallbackName: project.projectName,
              floorPlansOnly,
              cookie: activeCookie,
              fetchImpl,
            }),
            { onRetry: (info) => logRateLimitRetry({ ...info, context: `project ${project.projectId}` }) },
          );
        } catch (error) {
          const details = extractErrorDetails(error);
          if (details.isFatalRateLimit) {
            job.fatalError = details.message;
            logError(`FATAL ${job.fatalError}`);
            logError(`Stopping early. Progress saved to ${job.csvPath} — resume once rate limit resets.`);
            break;
          }
          job.projectsFailed++;
          logError(`[Project ${projectIndex + 1}/${job.projectsTotal}] ${project.projectName} (${project.projectId}) fetch failed: ${details.message}`);
          await queueCsvRow({
            projectId: project.projectId,
            projectName: project.projectName,
            tier: project.tier,
            imageId: '',
            documentId: '',
            imageType: '',
            source: '',
            mimeType: '',
            isFloorPlan: '',
            isFloorPlanProb: '',
            clearSingleImage: '',
            clearSingleImageProb: '',
            multiplePlansCombined: '',
            multiplePlansCombinedProb: '',
            poorQuality: '',
            poorQualityProb: '',
            visualQualityScore: '',
            visualQualityLabel: '',
            qualityVerdict: '',
            opsCategory: '',
            hasPolygon: project.hasPolygon ?? '',
            inputTokens: '',
            status: 'project_fetch_failed',
            error: details.message,
          });
          job.projectsCompleted++;
          continue;
        }

        const rl = detail.rateLimit;
        if (rl && (detailFetches === 1 || rl.remaining <= 50 || detailFetches % 100 === 0)) {
          log(`Gruha detail quota: remaining=${rl.remaining}/${rl.limit} (reset in ${rl.resetSeconds}s)`);
        }

        const resolvedHasPolygon = detail.hasPolygon ?? project.hasPolygon ?? '';
        const handleProactiveQuota = async () => {
          if (!rl || rl.remaining > 1) return false;
          if (rl.resetSeconds <= 120) {
            const waitMs = (rl.resetSeconds + 1) * 1000;
            log(`Gruha detail quota near 0 (${rl.remaining}/${rl.limit}) — waiting ${rl.resetSeconds + 1}s for reset...`);
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            return false;
          }
          job.fatalError = `Gruha hourly detail quota reached (${rl.remaining}/${rl.limit} remaining, resets in ${rl.resetSeconds}s). Resume later to continue.`;
          logError(`FATAL ${job.fatalError}`);
          logError(`Stopping cleanly before HTTP 429. Progress saved to ${job.csvPath}.`);
          return true;
        };

        if (onlyWithPolygon && detail.hasPolygon === false) {
          job.projectsSkippedNoPolygon++;
          job.skippedNoPolygonProjectIds.add(project.projectId);
          log(`[Project ${projectIndex + 1}/${job.projectsTotal}] ${detail.projectName} (${project.projectId}) — skipped (detail has_polygon=false)`);
          await queueCsvRow({
            projectId: project.projectId,
            projectName: detail.projectName,
            tier: project.tier,
            imageId: '',
            documentId: '',
            imageType: '',
            source: '',
            mimeType: '',
            isFloorPlan: '',
            isFloorPlanProb: '',
            clearSingleImage: '',
            clearSingleImageProb: '',
            multiplePlansCombined: '',
            multiplePlansCombinedProb: '',
            poorQuality: '',
            poorQualityProb: '',
            visualQualityScore: '',
            visualQualityLabel: '',
            qualityVerdict: '',
            opsCategory: '',
            hasPolygon: false,
            inputTokens: '',
            status: 'skipped_no_polygon',
            error: '',
          });
          job.projectsCompleted++;
          if (await handleProactiveQuota()) break;
          continue;
        }

        const totalImagesInProject = detail.images.length;
        const unitNoun = floorPlansOnly ? 'floor-plan images' : 'images';
        log(`[Project ${projectIndex + 1}/${job.projectsTotal}] ${detail.projectName} (${project.projectId}) — ${totalImagesInProject} ${unitNoun}, ${detail.skippedNonImages} PDFs skipped`);

        job.skippedNonImages += detail.skippedNonImages;

        if (totalImagesInProject === 0) {
          job.noFloorPlanProjectIds.add(project.projectId);
          await queueCsvRow({
            projectId: project.projectId,
            projectName: detail.projectName,
            tier: project.tier,
            imageId: '',
            documentId: '',
            imageType: '',
            source: '',
            mimeType: '',
            isFloorPlan: '',
            isFloorPlanProb: '',
            clearSingleImage: '',
            clearSingleImageProb: '',
            multiplePlansCombined: '',
            multiplePlansCombinedProb: '',
            poorQuality: '',
            poorQualityProb: '',
            visualQualityScore: '',
            visualQualityLabel: '',
            qualityVerdict: '',
            opsCategory: '',
            hasPolygon: resolvedHasPolygon,
            inputTokens: '',
            status: floorPlansOnly ? 'no_floor_plans' : 'no_images',
            error: '',
          });
          job.projectsCompleted++;
          if (await handleProactiveQuota()) break;
          continue;
        }

        job.imagesDiscovered += totalImagesInProject;
        for (const item of detail.images) {
          imageRegistry.set(item.imageId, { url: item.sourceUrl, mimeType: item.mimeType, projectId: item.projectId, floorPlansOnly });
        }

        let index = 0;
        const workerCount = Math.min(concurrency, totalImagesInProject);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!job.cancelled && !job.fatalError && index < totalImagesInProject) {
              const itemIndex = index++;
              const item = detail.images[itemIndex];
              const key = `${item.projectId}:${item.imageId}`;
              try {
                if (completedKeys.has(key)) {
                  job.imagesSkippedCached++;
                  job.imagesScanned++;
                  log(`  ↷ [${itemIndex + 1}/${totalImagesInProject}] ${item.imageType} (${item.imageId}) skipped (already ok in CSV)`);
                  continue;
                }

                const { answers, usage } = await withRetries(
                  async () => {
                    const fetched = await downloadProtectedImage({
                      imageId: item.imageId,
                      url: item.sourceUrl,
                      mimeType: item.mimeType,
                      projectId: item.projectId,
                      floorPlansOnly,
                    }, activeCookie);
                    return analyze(
                      client,
                      { data: fetched.bytes.toString('base64'), mimeType: fetched.mimeType },
                      { projectName: item.projectName, imageType: item.imageType },
                    );
                  },
                  { onRetry: (info) => logRateLimitRetry({ ...info, context: `image ${item.imageId}` }) },
                );

                const floorPlanProb = answers.is_floor_plan.noul;
                const clearProb = answers.clear_single_image.noul;
                const multiProb = answers.multiple_plans_combined.noul;
                const poorProb = answers.poor_quality.noul;
                const qualityScore = answers.visual_quality.score;
                const qualityLabel = visualQualityLabel(qualityScore);
                const inputTokens = usage?.total_input_tokens ?? 0;

                const isFloorPlan = floorPlanProb >= 0.5;
                const clearSingleImage = clearProb >= 0.5;
                const multiplePlansCombined = multiProb >= 0.5;
                const poorQuality = poorProb >= 0.5;
                const { qualityVerdict, opsCategory } = classifyOpsVerdict({
                  isFloorPlan,
                  clearSingleImage,
                  multiplePlansCombined,
                  poorQuality,
                  poorQualityProb: poorProb,
                  visualQualityScore: qualityScore,
                });

                const row = {
                  projectId: item.projectId,
                  projectName: item.projectName,
                  tier: item.tier,
                  imageId: item.imageId,
                  documentId: item.documentId,
                  imageType: item.imageType,
                  source: item.source,
                  mimeType: item.mimeType,
                  isFloorPlan,
                  isFloorPlanProb: floorPlanProb,
                  clearSingleImage,
                  clearSingleImageProb: clearProb,
                  multiplePlansCombined,
                  multiplePlansCombinedProb: multiProb,
                  poorQuality,
                  poorQualityProb: poorProb,
                  visualQualityScore: qualityScore,
                  visualQualityLabel: qualityLabel,
                  qualityVerdict,
                  opsCategory,
                  hasPolygon: resolvedHasPolygon,
                  inputTokens,
                  imageUrl: `/v1/projects/images/${encodeURIComponent(item.imageId)}`,
                  status: 'ok',
                  error: '',
                };

                completedKeys.add(key);
                job.totalInputTokens += inputTokens;
                job.imagesScanned++;
                job.results.push(row);
                await queueCsvRow(row);
                log(
                  `  ✓ [${itemIndex + 1}/${totalImagesInProject}] ${item.imageType} (${item.imageId}) | `
                  + `floor_plan=${row.isFloorPlan} (${Math.round(floorPlanProb * 100)}%) | `
                  + `clear=${row.clearSingleImage} (${Math.round(clearProb * 100)}%) | `
                  + `multi=${row.multiplePlansCombined} (${Math.round(multiProb * 100)}%) | `
                  + `poor=${row.poorQuality} (${Math.round(poorProb * 100)}%) | `
                  + `verdict=${qualityVerdict} (${qualityLabel}) | ops=${opsCategory} | ${inputTokens} tok`,
                );
              } catch (error) {
                const details = extractErrorDetails(error);
                if (details.isFatalBillingOrAuth || details.isFatalRateLimit) {
                  if (!job.fatalError) {
                    job.fatalError = details.isFatalRateLimit ? details.message : `HTTP ${details.status}: ${details.message}`;
                    logError(`FATAL ${job.fatalError}`);
                    logError(`Stopping early. Progress saved to ${job.csvPath} — resume once ready.`);
                  }
                  break;
                }

                job.imagesFailed++;
                job.imagesScanned++;
                logError(
                  `  ✗ [${itemIndex + 1}/${totalImagesInProject}] ${item.imageType} (${item.imageId}) — `
                  + `${details.status ? `HTTP ${details.status}: ` : ''}${details.message}`,
                );
                await queueCsvRow({
                  projectId: item.projectId,
                  projectName: item.projectName,
                  tier: item.tier,
                  imageId: item.imageId,
                  documentId: item.documentId,
                  imageType: item.imageType,
                  source: item.source,
                  mimeType: item.mimeType,
                  isFloorPlan: '',
                  isFloorPlanProb: '',
                  clearSingleImage: '',
                  clearSingleImageProb: '',
                  multiplePlansCombined: '',
                  multiplePlansCombinedProb: '',
                  poorQuality: '',
                  poorQualityProb: '',
                  visualQualityScore: '',
                  visualQualityLabel: '',
                  qualityVerdict: '',
                  opsCategory: '',
                  hasPolygon: resolvedHasPolygon,
                  inputTokens: '',
                  status: 'failed',
                  error: details.message,
                });
              }
            }
          }),
        );

        if (!job.cancelled && !job.fatalError) {
          job.projectsCompleted++;
          if (await handleProactiveQuota()) break;
        }
      }

      await appendChain;
      if (job.fatalError) {
        job.status = 'failed';
        job.error = job.fatalError;
      } else {
        job.status = job.cancelled ? 'cancelled' : 'completed';
      }
      job.finishedAt = Date.now();
      const summary = computeProjectSummary(job);
      log(
        `Finished (${job.status}): ${job.projectsCompleted}/${job.projectsTotal} projects | `
        + `scanned=${job.imagesScanned} (resumed=${job.imagesSkippedCached}, failed=${job.imagesFailed}) | `
        + `tokens=${job.totalInputTokens} | CSV=${job.csvPath}`,
      );
      log(
        `Projects with good floor plans: ${summary.projectsWithGoodFloorPlans}/${job.projectsCompleted} `
        + `(${summary.projectsWithFloorPlans} have floor plans, ${summary.projectsWithNoFloorPlans} have none, `
        + `${job.projectsSkippedNoPolygon} skipped has_polygon=false)`,
      );
    } catch (error) {
      await appendChain.catch(() => {});
      const details = extractErrorDetails(error);
      job.status = job.cancelled ? 'cancelled' : 'failed';
      job.error = job.cancelled ? null : details.message;
      job.finishedAt = Date.now();
      logError(`Gruha projects analysis failed: ${details.message}`);
    }
  }

  return {
    reportsDir,
    start({
      maxProjects,
      offset = 0,
      tiers,
      resumeCsvPath = null,
      inputProjects = null,
      onlyWithPolygon = false,
      floorPlansOnly = false,
    } = {}) {
      prune();
      const resolvedTiers = tiers ?? (onlyWithPolygon ? POLYGON_TIERS : TIERS);
      const id = randomUUID();
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const prefix = onlyWithPolygon && floorPlansOnly ? 'polygon-floor-plans' : 'projects-analysis';
      const defaultFileName = `${prefix}-${timestamp}-${id.slice(0, 8)}.csv`;
      const csvPath = resumeCsvPath ? path.resolve(resumeCsvPath) : path.join(reportsDir, defaultFileName);
      const csvFileName = path.basename(csvPath);

      const job = {
        id,
        status: 'running',
        onlyWithPolygon: Boolean(onlyWithPolygon),
        floorPlansOnly: Boolean(floorPlansOnly),
        projectsTotal: 0,
        projectsCompleted: 0,
        projectsSkippedCached: 0,
        projectsSkippedNoPolygon: 0,
        projectsFailed: 0,
        currentProjectId: null,
        currentProjectName: null,
        imagesDiscovered: 0,
        imagesScanned: 0,
        imagesSkippedCached: 0,
        imagesFailed: 0,
        skippedNonImages: 0,
        totalInputTokens: 0,
        noFloorPlanProjectIds: new Set(),
        skippedNoPolygonProjectIds: new Set(),
        csvFileName,
        csvPath,
        resumedFromCsv: Boolean(resumeCsvPath),
        listingMeta: null,
        results: [],
        csvRows: [],
        error: null,
        fatalError: null,
        cancelled: false,
      };
      jobs.set(id, job);
      void run(job, {
        maxProjects,
        offset,
        tiers: resolvedTiers,
        resumeCsvPath,
        inputProjects,
        onlyWithPolygon: job.onlyWithPolygon,
        floorPlansOnly: job.floorPlansOnly,
      });
      return snapshot(job);
    },
    get(id, since) {
      prune();
      const job = jobs.get(id);
      return job ? snapshot(job, since) : null;
    },
    getCsvRows(id) {
      const job = jobs.get(id);
      return job ? [...job.csvRows] : null;
    },
    cancel(id) {
      prune();
      const job = jobs.get(id);
      if (!job) return null;
      job.cancelled = true;
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      return snapshot(job);
    },
    async getImage(imageId) {
      const entry = imageRegistry.get(imageId);
      if (!entry) return null;
      return downloadProtectedImage({ ...entry, imageId }, resolveLiveCookie(cookie));
    },
  };
}
