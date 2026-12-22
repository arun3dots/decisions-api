import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseCsv } from './gruha-projects-analyzer.js';

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const DEFAULT_MAX_BYTES = 80 * 1024 * 1024;
const TIER_ORDER = { gold: 0, silver: 1, copper: 2, pre_launch: 3 };

export function getS3ConfigFromEnv(env = process.env) {
  const bucket = env.S3_BUCKET?.trim();
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (!bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    bucket,
    region: env.AWS_REGION?.trim() || 'ap-south-1',
    accessKeyId,
    secretAccessKey,
    endpointUrl: env.AWS_ENDPOINT_URL?.trim() || '',
  };
}

export function detectMimeFromBytes(bytes, fallbackMime = '', label = '') {
  if (bytes && bytes.length >= 4) {
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
  }
  const cleanFallback = String(fallbackMime ?? '').split(';')[0].trim().toLowerCase();
  if (cleanFallback && cleanFallback !== 'application/octet-stream') return cleanFallback;
  const lower = String(label ?? '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return cleanFallback || 'application/octet-stream';
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key, value) {
  return createHmac('sha256', key).update(value).digest();
}

function encodeS3Key(key) {
  return key
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join('/');
}

/**
 * Fetches an object directly from S3 (or S3-compatible endpoint) using AWS SigV4.
 */
export async function fetchS3Object(
  key,
  s3Config,
  {
    maxBytes = DEFAULT_MAX_BYTES,
    fetchImpl = fetch,
    timeoutMs = 45000,
    maxRetries = 4,
    fallbackMime = '',
    label = '',
  } = {},
) {
  const { bucket, region, accessKeyId, secretAccessKey, endpointUrl } = s3Config || {};
  if (!bucket || !accessKeyId || !secretAccessKey) {
    throw new Error('Missing S3_BUCKET / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY');
  }

  let cleanKey = String(key || '').replace(/^\/+/, '');
  if (cleanKey.startsWith(`${bucket}/`)) {
    cleanKey = cleanKey.slice(bucket.length + 1);
  }

  const execute = async () => {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const service = 's3';
    const payloadHash = sha256Hex('');

    let host;
    let canonicalUri;
    let url;
    if (endpointUrl) {
      const ep = new URL(endpointUrl);
      host = ep.host;
      canonicalUri = `/${bucket}/${encodeS3Key(cleanKey)}`;
      url = `${ep.protocol}//${host}${canonicalUri}`;
    } else {
      host = `${bucket}.s3.${region}.amazonaws.com`;
      canonicalUri = `/${encodeS3Key(cleanKey)}`;
      url = `https://${host}${canonicalUri}`;
    }

    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = ['GET', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, service);
    const kSigning = hmac(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Host: host,
        'x-amz-date': amzDate,
        'x-amz-content-sha256': payloadHash,
        Authorization: authorization,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const err = new Error(`S3 GetObject failed (HTTP ${response.status}) for ${cleanKey}`);
      err.status = response.status;
      throw err;
    }

    const contentLength = Number(response.headers?.get?.('content-length'));
    if (contentLength > maxBytes) {
      const err = new Error(`S3 object exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${contentLength} bytes)`);
      err.status = 413;
      throw err;
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) {
      const err = new Error(`S3 object exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${bytes.length} bytes)`);
      err.status = 413;
      throw err;
    }

    const headerMime = response.headers?.get?.('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
    const mimeType = detectMimeFromBytes(bytes, headerMime || fallbackMime, label || cleanKey);
    return { bytes, mimeType };
  };

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await execute();
    } catch (err) {
      const status = err?.status ?? err?.cause?.status;
      if (status === 400 || status === 403 || status === 404 || status === 413 || attempt === maxRetries) {
        throw err;
      }
      const delayMs = 1000 * (2 ** (attempt - 1)) + Math.floor(Math.random() * 400);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export function isSupportedAssetMime(mime) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  return clean === 'application/pdf' || IMAGE_MIME_TYPES.has(clean);
}

/**
 * Loads `reports/rera-db-export.csv` (matching `rera-db-runner.mjs` format) grouped by `project_id`,
 * optionally filtered and tier-ordered via the cached Gruha listing JSON.
 */
export async function loadDbExportDocumentsByProject(
  dbExportPath = path.resolve(process.cwd(), 'reports', 'rera-db-export.csv'),
  {
    listingPath = path.resolve(process.cwd(), '.cache', 'gruha-listing-beta.app.gruha.ai-gold_silver_copper.json'),
    tiers = ['gold', 'silver', 'copper'],
    filterToListing = true,
  } = {},
) {
  const resolvedCsv = path.resolve(dbExportPath);
  if (!existsSync(resolvedCsv)) {
    throw new Error(`DB export CSV not found: ${resolvedCsv}`);
  }

  const allowedTiers = new Set((tiers || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
  const listingMetaByProject = new Map();
  if (listingPath && existsSync(path.resolve(listingPath))) {
    try {
      const listing = JSON.parse(await readFile(path.resolve(listingPath), 'utf8'));
      for (const p of listing.projects ?? []) {
        if (!p.projectId) continue;
        listingMetaByProject.set(p.projectId, {
          tier: String(p.tier ?? '').toLowerCase(),
          projectName: p.projectName || '',
          slug: p.slug || '',
          hasPolygon: Boolean(p.hasPolygon),
        });
      }
    } catch {
      // Optional enrichment cache.
    }
  }

  const raw = await readFile(resolvedCsv, 'utf8');
  const parsed = parseCsv(raw);
  if (parsed.length <= 1) {
    return { projects: [], byProject: new Map(), totalRows: 0 };
  }

  const idx = new Map(parsed[0].map((h, i) => [h.trim(), i]));
  const get = (row, name) => {
    const i = idx.get(name);
    return i === undefined ? '' : (row[i] ?? '').trim();
  };

  const byProject = new Map();
  const seenDocs = new Map();
  let totalRows = 0;

  for (let i = 1; i < parsed.length; i++) {
    const r = parsed[i];
    const projectId = get(r, 'project_id');
    const documentId = get(r, 'document_id');
    if (!projectId || !documentId) continue;

    const listingMeta = listingMetaByProject.get(projectId);
    if (filterToListing && listingMetaByProject.size > 0) {
      if (!listingMeta) continue;
      if (allowedTiers.size > 0 && !allowedTiers.has(listingMeta.tier)) continue;
    }

    const tier = listingMeta?.tier || get(r, 'tier').toLowerCase() || '';
    const projectName = get(r, 'project_name') || listingMeta?.projectName || projectId;
    const hasPolygon = get(r, 'has_polygon') === 't' || get(r, 'has_polygon') === 'true' || Boolean(listingMeta?.hasPolygon);
    const sizeRaw = get(r, 'file_size_bytes');
    const contentType = (get(r, 'content_type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();

    if (!byProject.has(projectId)) {
      byProject.set(projectId, { projectId, projectName, tier, hasPolygon, files: [] });
      seenDocs.set(projectId, new Set());
    }
    const docSet = seenDocs.get(projectId);
    if (docSet.has(documentId)) continue;
    docSet.add(documentId);

    const file = {
      documentId,
      documentLabel: get(r, 'document_label') || documentId,
      s3StorageId: get(r, 's3_storage_id'),
      contentType,
      fileSizeBytes: sizeRaw === '' ? null : Number(sizeRaw),
      source: get(r, 'source') || 'project_documents',
      imageType: get(r, 'image_type'),
      sourceUrl: null,
    };
    byProject.get(projectId).files.push(file);
    totalRows++;
  }

  const projects = [...byProject.values()]
    .map(({ projectId, projectName, tier, hasPolygon, files }) => ({
      projectId,
      projectName,
      tier,
      hasPolygon,
      docCount: files.length,
    }))
    .sort((a, b) => (TIER_ORDER[a.tier] ?? 9) - (TIER_ORDER[b.tier] ?? 9) || a.projectName.localeCompare(b.projectName));

  return { projects, byProject, totalRows };
}
