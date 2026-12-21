import 'dotenv/config';
import { createHash, createHmac } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { classifyReraDocument, createDecisionClient } from '../src/decisions.js';
import { escapeCsvCell, extractErrorDetails, parseCsv, withRetries } from '../src/gruha-projects-analyzer.js';
import {
  BROKEN_FILE_LABEL,
  formatFileSize,
  formatReraAnalysisCsv,
  formatReraAnalysisRow,
  loadCompletedReraFromCsv,
  RERA_CSV_HEADERS,
} from '../src/gruha-rera-analyzer.js';
import { normalizeImageForAnalysis } from '../src/image-resize.js';
import { renderPdfFirstPageFromBuffer } from '../src/pdf-pages.js';

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;
const TIER_ORDER = { gold: 0, silver: 1, copper: 2 };

function parseArgs(argv) {
  const args = {
    dbExport: './reports/rera-db-export.csv',
    resume: './reports/rera-files-2026-12-15T08-00-27-bcabac65.csv',
    listing: './.cache/gruha-listing-beta.app.gruha.ai-gold_silver_copper.json',
    tiers: ['gold', 'silver', 'copper'],
    concurrency: 6,
    limit: Infinity,
    targetCleanProjects: 0,
    exportClean: '',
    projectIds: [],
    includeSlug: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db-export' && argv[i + 1]) args.dbExport = argv[++i];
    else if (a === '--resume' && argv[i + 1]) args.resume = argv[++i];
    else if (a === '--listing' && argv[i + 1]) args.listing = argv[++i];
    else if (a === '--tiers' && argv[i + 1]) {
      args.tiers = argv[++i].split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--concurrency' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) args.concurrency = Math.floor(n);
    } else if (a === '--limit' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) args.limit = Math.floor(n);
    } else if (a === '--target-clean-projects' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) args.targetCleanProjects = Math.floor(n);
    } else if (a === '--export-clean' && argv[i + 1]) {
      args.exportClean = argv[++i];
    } else if (a === '--project-ids' && argv[i + 1]) {
      args.projectIds = argv[++i].split(',').map((id) => id.trim()).filter(Boolean);
    } else if (a === '--include-slug') {
      args.includeSlug = true;
    }
  }
  return args;
}

function toProjectSlug(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isPdfOrImageRow(row) {
  const ct = String(row?.contentType ?? '').split(';')[0].trim().toLowerCase();
  if (ct === 'application/pdf' || IMAGE_MIME_TYPES.has(ct)) return true;
  const label = String(row?.documentLabel ?? '').trim().toLowerCase();
  return /\.(pdf|png|jpe?g|webp)$/.test(label);
}

function isCrystalCleanRow(row) {
  if (!row || row.status !== 'ok' || !row.categoryGroup || !row.documentType) return false;
  if (row.classificationMethod === 'gemini_filename_text' && isPdfOrImageRow(row)) return false;
  return true;
}

function detectMimeFromBytes(bytes, fallbackMime = '', label = '') {
  if (bytes && bytes.length >= 4) {
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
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
    .map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');
}

async function fetchS3Object(key, { bucket, region, accessKeyId, secretAccessKey, endpointUrl }) {
  let cleanKey = key.replace(/^\/+/, '');
  if (cleanKey.startsWith(`${bucket}/`)) {
    cleanKey = cleanKey.slice(bucket.length + 1);
  }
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

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Host: host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      Authorization: authorization,
    },
  });

  if (!response.ok) {
    const err = new Error(`S3 GetObject failed (HTTP ${response.status}) for ${cleanKey}`);
    err.status = response.status;
    throw err;
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (contentLength > MAX_DOWNLOAD_BYTES) {
    const err = new Error(`S3 object exceeds 80 MiB limit (${contentLength} bytes)`);
    err.status = 413;
    throw err;
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) {
    const err = new Error(`S3 object exceeds 80 MiB limit (${bytes.length} bytes)`);
    err.status = 413;
    throw err;
  }

  const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
  return { bytes, mimeType };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const strictCleanMode = args.targetCleanProjects > 0 || Boolean(args.exportClean);
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const s3Config = {
    bucket: process.env.S3_BUCKET?.trim(),
    region: process.env.AWS_REGION?.trim() || 'ap-south-1',
    accessKeyId: process.env.AWS_ACCESS_KEY_ID?.trim(),
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY?.trim(),
    endpointUrl: process.env.AWS_ENDPOINT_URL?.trim() || '',
  };

  if (!apiKey) throw new Error('GEMINI_API_KEY is missing in .env');
  if (!s3Config.bucket || !s3Config.accessKeyId || !s3Config.secretAccessKey) {
    throw new Error('Missing S3_BUCKET / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in .env');
  }

  const allowedTiers = new Set(args.tiers);
  const listing = JSON.parse(await readFile(path.resolve(args.listing), 'utf8'));
  const activeTierByProject = new Map();
  const projectOrder = [];
  for (const p of listing.projects ?? []) {
    const tier = String(p.tier ?? '').toLowerCase();
    if (p.projectId && allowedTiers.has(tier)) {
      activeTierByProject.set(p.projectId, tier);
      projectOrder.push(p.projectId);
    }
  }

  const resumePath = path.resolve(args.resume);
  await mkdir(path.dirname(resumePath), { recursive: true });
  const checkpoint = await loadCompletedReraFromCsv(resumePath, { requireAiVerified: true });

  const cleanRowByKey = new Map();
  const completedKeys = new Set();
  for (const r of checkpoint.existingRows) {
    if (r.status !== 'ok') continue;
    const key = `${r.projectId}:${r.documentId}`;
    if (strictCleanMode) {
      if (isCrystalCleanRow(r)) {
        cleanRowByKey.set(key, r);
        completedKeys.add(key);
      }
    } else {
      if (isCrystalCleanRow(r)) cleanRowByKey.set(key, r);
      completedKeys.add(key);
    }
  }

  if (!checkpoint.exists) {
    await writeFile(resumePath, `${RERA_CSV_HEADERS.join(',')}\r\n`, 'utf8');
  } else if (!checkpoint.endsWithNewline) {
    await appendFile(resumePath, '\r\n', 'utf8');
  }

  console.log(
    `[db-runner] Loaded ${completedKeys.size} ${strictCleanMode ? 'crystal-clean' : 'AI/broken'} rows from ${path.basename(resumePath)}`,
  );
  console.log(`[db-runner] Active projects in tiers [${args.tiers.join(', ')}]: ${activeTierByProject.size}`);

  const raw = await readFile(path.resolve(args.dbExport), 'utf8');
  const parsed = parseCsv(raw);
  const idx = new Map(parsed[0].map((h, i) => [h.trim(), i]));
  const get = (row, name) => {
    const i = idx.get(name);
    return i === undefined ? '' : (row[i] ?? '').trim();
  };

  const docsByProject = new Map();
  for (let i = 1; i < parsed.length; i++) {
    const r = parsed[i];
    const projectId = get(r, 'project_id');
    const documentId = get(r, 'document_id');
    const tier = activeTierByProject.get(projectId);
    if (!projectId || !documentId || !tier) continue;
    const sizeRaw = get(r, 'file_size_bytes');
    const item = {
      projectId,
      projectName: get(r, 'project_name') || projectId,
      tier,
      hasPolygon: get(r, 'has_polygon') === 't' || get(r, 'has_polygon') === 'true',
      documentId,
      documentLabel: get(r, 'document_label') || documentId,
      s3StorageId: get(r, 's3_storage_id'),
      contentType: (get(r, 'content_type') || 'application/octet-stream').split(';')[0].trim().toLowerCase(),
      fileSizeBytes: sizeRaw === '' ? null : Number(sizeRaw),
      source: get(r, 'source') || 'project_documents',
      imageType: get(r, 'image_type'),
    };
    if (!docsByProject.has(projectId)) docsByProject.set(projectId, new Map());
    const projMap = docsByProject.get(projectId);
    const key = `${projectId}:${documentId}`;
    if (!projMap.has(key)) projMap.set(key, item);
  }

  let selectedProjectIds;
  const remainingCountByProject = new Map();
  if (args.projectIds.length > 0) {
    selectedProjectIds = args.projectIds.filter((pid) => docsByProject.has(pid));
    console.log(`[db-runner] Scoped to ${selectedProjectIds.length}/${args.projectIds.length} requested project_ids`);
  } else if (args.targetCleanProjects > 0) {
    const ranked = [];
    for (const [pid, docMap] of docsByProject) {
      let needAi = 0;
      let needBytes = 0;
      let remainingTotal = 0;
      for (const [key, item] of docMap) {
        if (completedKeys.has(key)) continue;
        remainingTotal++;
        const isBroken = (item.fileSizeBytes === 0 && item.source === 'project_documents')
          || item.contentType === 'text/html';
        if (!isBroken) {
          needAi++;
          needBytes += item.fileSizeBytes ?? 0;
        }
      }
      remainingCountByProject.set(pid, remainingTotal);
      ranked.push({
        pid,
        tierRank: TIER_ORDER[activeTierByProject.get(pid)] ?? 9,
        needAi,
        needBytes,
        totalDocs: docMap.size,
      });
    }
    ranked.sort((a, b) => a.needAi - b.needAi || a.needBytes - b.needBytes || a.tierRank - b.tierRank);
    const chosen = ranked.slice(0, args.targetCleanProjects);
    selectedProjectIds = chosen.map((x) => x.pid);
    const alreadyCleanCount = chosen.filter((x) => remainingCountByProject.get(x.pid) === 0).length;
    const totalAiNeeded = chosen.reduce((s, x) => s + x.needAi, 0);
    console.log(
      `[db-runner] Target clean projects: ${chosen.length} (${alreadyCleanCount} already 100% clean, `
      + `${chosen.length - alreadyCleanCount} to finish, ${totalAiNeeded} AI files needed)`,
    );
  } else {
    selectedProjectIds = [...docsByProject.keys()].sort(
      (a, b) => (TIER_ORDER[activeTierByProject.get(a)] ?? 9) - (TIER_ORDER[activeTierByProject.get(b)] ?? 9),
    );
  }

  const queue = [];
  let skippedDone = 0;
  for (const pid of selectedProjectIds) {
    const docMap = docsByProject.get(pid);
    if (!docMap) continue;
    for (const [key, item] of docMap) {
      if (completedKeys.has(key)) {
        skippedDone++;
      } else {
        queue.push(item);
      }
    }
  }

  const exportCleanSnapshot = async () => {
    if (!args.exportClean) return null;
    const outPath = path.resolve(args.exportClean);
    await mkdir(path.dirname(outPath), { recursive: true });
    const rowsOut = [];
    let cleanProjectsCount = 0;
    const candidateIds = args.targetCleanProjects > 0 ? selectedProjectIds : projectOrder;
    for (const pid of candidateIds) {
      const docMap = docsByProject.get(pid);
      if (!docMap || docMap.size === 0) continue;
      const projRows = [];
      let allClean = true;
      for (const key of docMap.keys()) {
        const r = cleanRowByKey.get(key);
        if (!isCrystalCleanRow(r)) {
          allClean = false;
          break;
        }
        projRows.push(r);
      }
      if (allClean) {
        cleanProjectsCount++;
        rowsOut.push(...projRows);
      }
    }
    if (args.includeSlug) {
      const headersWithSlug = [RERA_CSV_HEADERS[0], RERA_CSV_HEADERS[1], 'project_slug', ...RERA_CSV_HEADERS.slice(2)];
      const lines = [headersWithSlug.join(',')];
      for (const row of rowsOut) {
        const fileSize = row.fileSize || formatFileSize(row.fileSizeBytes);
        lines.push(
          [
            row.projectId,
            row.projectName,
            toProjectSlug(row.projectName),
            row.tier,
            row.hasPolygon ?? '',
            row.documentId,
            row.documentLabel,
            row.categoryGroup ?? '',
            row.documentType ?? '',
            fileSize,
            row.contentType,
            row.source,
            row.confidence ?? '',
            row.classificationMethod ?? '',
            row.inputTokens ?? '',
            row.status,
            row.error ?? '',
          ]
            .map(escapeCsvCell)
            .join(','),
        );
      }
      await writeFile(outPath, `${lines.join('\r\n')}\r\n`, 'utf8');
    } else {
      await writeFile(outPath, formatReraAnalysisCsv(rowsOut), 'utf8');
    }
    return { outPath, cleanProjectsCount, totalRows: rowsOut.length };
  };

  const work = Number.isFinite(args.limit) ? queue.slice(0, args.limit) : queue;
  const logEvery = args.targetCleanProjects > 0 ? 10 : 25;
  console.log(`[db-runner] Skipped already-clean: ${skippedDone} | Queued: ${work.length} | Concurrency: ${args.concurrency}`);

  if (work.length === 0) {
    const snap = await exportCleanSnapshot();
    if (snap) {
      console.log(`[db-runner] Exported ${snap.cleanProjectsCount} crystal-clean projects (${snap.totalRows} rows) -> ${snap.outPath}`);
    } else {
      console.log('[db-runner] Nothing left to process.');
    }
    return;
  }

  let cleanProjectsDone = selectedProjectIds.filter((pid) => (remainingCountByProject.get(pid) ?? 0) === 0).length;

  const client = createDecisionClient(apiKey);
  let appendChain = Promise.resolve();
  const writeRow = (row) => {
    appendChain = appendChain.then(() => appendFile(resumePath, `${formatReraAnalysisRow(row)}\r\n`, 'utf8'));
    return appendChain;
  };

  let stopRequested = false;
  process.on('SIGINT', () => {
    if (!stopRequested) {
      stopRequested = true;
      console.log('\n[db-runner] SIGINT received — finishing in-flight items and saving CSV...');
    }
  });

  let cursor = 0;
  let processed = 0;
  let aiCount = 0;
  let brokenCount = 0;
  let failedCount = 0;
  let totalTokens = 0;
  let fatalError = null;
  const startedAt = Date.now();

  const workerCount = Math.min(args.concurrency, work.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!stopRequested && !fatalError && cursor < work.length) {
        const item = work[cursor++];
        const key = `${item.projectId}:${item.documentId}`;
        const isMetadataBroken = (item.fileSizeBytes === 0 && item.source === 'project_documents')
          || item.contentType === 'text/html';

        try {
          let categoryGroup;
          let documentType;
          let confidence;
          let classificationMethod;
          let inputTokens = 0;
          let resolvedBytes = item.fileSizeBytes;
          let resolvedSize = formatFileSize(resolvedBytes);

          if (isMetadataBroken) {
            categoryGroup = BROKEN_FILE_LABEL;
            documentType = BROKEN_FILE_LABEL;
            confidence = 1;
            classificationMethod = 'metadata_rule';
            brokenCount++;
          } else {
            let textExcerpt = '';
            let image = null;
            let sourceKind = 'filename_text';
            let downloadedEmptyOrHtml = false;

            if (item.s3StorageId) {
              try {
                const maxNetworkRetries = 5;
                let fetched;
                for (let attempt = 1; attempt <= maxNetworkRetries; attempt++) {
                  try {
                    fetched = await fetchS3Object(item.s3StorageId, s3Config);
                    break;
                  } catch (netErr) {
                    const status = netErr?.status ?? netErr?.cause?.status;
                    if (status === 403 || status === 404 || status === 400 || status === 413) {
                      throw netErr;
                    }
                    if (attempt === maxNetworkRetries) throw netErr;
                    const delayMs = 1500 * (2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                  }
                }
                const mime = detectMimeFromBytes(fetched.bytes, fetched.mimeType || item.contentType, item.documentLabel);
                if (resolvedBytes === null || resolvedBytes === undefined || Number.isNaN(resolvedBytes)) {
                  resolvedBytes = fetched.bytes.length;
                  resolvedSize = formatFileSize(resolvedBytes);
                }
                if (fetched.bytes.length === 0 || mime === 'text/html') {
                  downloadedEmptyOrHtml = true;
                } else if (mime === 'application/pdf') {
                  const rendered = renderPdfFirstPageFromBuffer(fetched.bytes);
                  textExcerpt = rendered.textExcerpt;
                  if (rendered.image) {
                    image = { data: rendered.image.bytes.toString('base64'), mimeType: rendered.image.mimeType };
                    sourceKind = 'pdf_page1';
                  }
                } else if (IMAGE_MIME_TYPES.has(mime)) {
                  const normalized = normalizeImageForAnalysis(fetched.bytes, mime);
                  image = { data: normalized.bytes.toString('base64'), mimeType: normalized.mimeType };
                  sourceKind = 'image';
                }
              } catch (dlError) {
                const status = dlError?.status ?? dlError?.cause?.status;
                if (status === 403 || status === 404 || status === 400) {
                  throw dlError;
                }
                console.warn(`[db-runner] S3 download failed for ${item.documentLabel} (${item.s3StorageId}): ${dlError?.message || dlError}`);
                throw dlError;
              }
            }

            if (downloadedEmptyOrHtml) {
              categoryGroup = BROKEN_FILE_LABEL;
              documentType = BROKEN_FILE_LABEL;
              confidence = 1;
              classificationMethod = 'metadata_rule';
              brokenCount++;
            } else {
              if (strictCleanMode && sourceKind === 'filename_text') {
                throw new Error(`PDF/image could not be rendered for ${item.documentLabel}; refusing filename_text in clean mode`);
              }
              let aiResult;
              for (let aiAttempt = 1; aiAttempt <= 4; aiAttempt++) {
                try {
                  aiResult = await withRetries(() => classifyReraDocument(client, {
                    projectName: item.projectName,
                    documentLabel: item.documentLabel,
                    contentType: item.contentType,
                    textExcerpt,
                    image,
                  }));
                  break;
                } catch (aiErr) {
                  const msg = String(aiErr?.message || aiErr || '');
                  const isTransientUnusable = /unusable|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg);
                  if (!isTransientUnusable || aiAttempt === 4) throw aiErr;
                  const waitMs = 3000 * (2 ** (aiAttempt - 1)) + Math.floor(Math.random() * 1000);
                  await new Promise((resolve) => setTimeout(resolve, waitMs));
                }
              }
              categoryGroup = aiResult.categoryGroup || 'Other Document';
              documentType = aiResult.documentType || aiResult.category || 'Other Document';
              confidence = Number(aiResult.confidence ?? 0);
              classificationMethod = `gemini_${sourceKind}`;
              inputTokens = aiResult.usage?.total_input_tokens ?? 0;
              totalTokens += inputTokens;
              aiCount++;
            }
          }

          const okRow = {
            projectId: item.projectId,
            projectName: item.projectName,
            tier: item.tier,
            hasPolygon: item.hasPolygon,
            documentId: item.documentId,
            documentLabel: item.documentLabel,
            categoryGroup,
            documentType,
            fileSize: resolvedSize,
            fileSizeBytes: resolvedBytes,
            contentType: item.contentType,
            source: item.source,
            confidence,
            classificationMethod,
            inputTokens,
            status: 'ok',
            error: '',
          };

          cleanRowByKey.set(key, okRow);
          await writeRow(okRow);

          if (args.targetCleanProjects > 0 && remainingCountByProject.has(item.projectId)) {
            const left = (remainingCountByProject.get(item.projectId) ?? 1) - 1;
            remainingCountByProject.set(item.projectId, left);
            if (left === 0) {
              cleanProjectsDone++;
              const totalProjDocs = docsByProject.get(item.projectId)?.size ?? 0;
              console.log(
                `[db-runner] Clean project ${cleanProjectsDone}/${args.targetCleanProjects} complete: `
                + `${item.projectName} (${totalProjDocs} files)`,
              );
              appendChain = appendChain.then(() => exportCleanSnapshot().catch(() => {}));
            }
          }
        } catch (error) {
          const details = extractErrorDetails(error);
          if (details.isFatalBillingOrAuth) {
            fatalError = details.message;
            console.error(`[db-runner] FATAL: ${details.message}`);
            break;
          }
          failedCount++;
          await writeRow({
            projectId: item.projectId,
            projectName: item.projectName,
            tier: item.tier,
            hasPolygon: item.hasPolygon,
            documentId: item.documentId,
            documentLabel: item.documentLabel,
            categoryGroup: '',
            documentType: '',
            fileSize: formatFileSize(item.fileSizeBytes),
            fileSizeBytes: item.fileSizeBytes,
            contentType: item.contentType,
            source: item.source,
            confidence: '',
            classificationMethod: '',
            inputTokens: '',
            status: 'failed',
            error: details.message,
          });
        }

        processed++;
        if (processed % logEvery === 0 || processed === work.length) {
          const elapsedSec = Math.max(1, (Date.now() - startedAt) / 1000);
          const ratePerMin = (processed / elapsedSec) * 60;
          const etaMin = ratePerMin > 0 ? ((work.length - processed) / ratePerMin).toFixed(1) : '?';
          console.log(
            `[db-runner] ${processed}/${work.length} | ai=${aiCount} broken=${brokenCount} failed=${failedCount}`
            + ` | ${ratePerMin.toFixed(1)} files/min | ETA ${etaMin} min | tok=${totalTokens}`,
          );
        }
      }
    }),
  );

  await appendChain;
  const finalSnap = await exportCleanSnapshot();
  if (finalSnap) {
    console.log(
      `[db-runner] Exported ${finalSnap.cleanProjectsCount} crystal-clean projects `
      + `(${finalSnap.totalRows} rows) -> ${finalSnap.outPath}`,
    );
  }
  console.log(
    `[db-runner] Done: processed=${processed}/${work.length} ai=${aiCount} broken=${brokenCount}`
    + ` failed=${failedCount} tokens=${totalTokens} -> ${resumePath}`,
  );
  if (fatalError) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[db-runner] Fatal error:', err?.message || err);
  process.exitCode = 1;
});
