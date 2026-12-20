import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { analyzeProjectGeoHazards, makeFactId } from './geo-hazards.js';
import {
  buildGruhaHeaders,
  defaultOrigin,
  escapeCsvCell,
  extractErrorDetails,
  fetchGruhaProjects,
  loadProjectListFromFile,
  makeHttpError,
  parseCsv,
  parseRateLimitHeader,
  parseRetryAfterMs,
  POLYGON_TIERS,
  resolveLiveCookie,
  withRetries,
} from './gruha-projects-analyzer.js';
import {
  BROKEN_FILE_LABEL,
  classifyReraByFilename,
  fetchGruhaProjectReraFiles,
} from './gruha-rera-analyzer.js';
import { normalizeImageForAnalysis } from './image-resize.js';
import {
  cropProofFromDocument,
  extractPdfPagesForInspection,
  formatNormalizedBbox,
  parseNormalizedBbox,
  saveProofCrop,
} from './proof-cropper.js';

const JOB_TTL_MS = 45 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export const DEFAULT_INTEL_MODEL = process.env.GEMINI_INTEL_MODEL || 'gemini-3.5-flash';
export const FALLBACK_INTEL_MODEL = 'gemini-3.5-flash-lite';

export const INTEL_DOMAINS = ['site', 'geo', 'floor_plan', 'noc_legal'];
export const VALID_AGENTS = new Set(['karthik', 'ananya', 'sana', 'sharon', 'simran', 'riya']);
export const VALID_VERDICTS = new Set(['GOOD', 'WATCH', 'RISK', 'INFO', 'MISSING']);

export const INTEL_CSV_HEADERS = [
  'fact_id',
  'project_id',
  'project_name',
  'tier',
  'entity_type',
  'entity_id',
  'entity_label',
  'agent_id',
  'domain',
  'fact_key',
  'question_intents',
  'verdict',
  'severity',
  'confidence',
  'structured_json',
  'hud_headline',
  'spoken_answer',
  'buyer_verify_q',
  'proof_worth_showing',
  'source_type',
  'source_doc_id',
  'source_page',
  'crop_bbox_norm',
  'proof_excerpt',
  'proof_caption',
  'proof_image_ref',
];

export const INTEL_SUMMARY_CSV_HEADERS = [
  'project_id',
  'project_name',
  'tier',
  'total_facts',
  'risk_count',
  'watch_count',
  'good_count',
  'info_count',
  'missing_count',
  'proof_crops_count',
  'geo_flags',
  'vaastu_room_flags',
  'noc_legal_flags',
  'site_finance_flags',
  'top_headlines',
];

const RERA_DOC_PRIORITY = new Map([
  // Tier 1: Critical NOCs & Affidavits-in-lieu
  ['Electricity NOC (BESCOM)', { priority: 100, agentId: 'sana', domain: 'noc_clearance', keywords: ['bescom', 'kva', 'kv', 'substation', 'transformer', 'tariff', 'temporary', 'affidavit'] }],
  ['Water & Sewage NOC (BWSSB)', { priority: 99, agentId: 'sana', domain: 'noc_clearance', keywords: ['bwssb', 'water', 'borewell', 'stp', 'sewage', 'kld', 'tanker', 'municipal'] }],
  ['Groundwater NOC (KGWA)', { priority: 94, agentId: 'sana', domain: 'noc_clearance', keywords: ['kgwa', 'groundwater', 'borewell', 'recharge', 'yield', 'valid'] }],
  ['Fire Safety NOC', { priority: 97, agentId: 'sana', domain: 'noc_clearance', keywords: ['fire', 'height', 'meters', 'floors', 'setback', 'valid'] }],
  ['Airport Height NOC (AAI / HAL)', { priority: 96, agentId: 'sana', domain: 'noc_clearance', keywords: ['aai', 'hal', 'height', 'amsl', 'elevation', 'valid', 'expiry'] }],
  ['Environmental Clearance', { priority: 95, agentId: 'sana', domain: 'noc_clearance', keywords: ['seiaa', 'ec', 'built-up', 'stp', 'cer', 'greenbelt', 'valid'] }],
  ['Pollution Control NOC (KSPCB)', { priority: 93, agentId: 'sana', domain: 'noc_clearance', keywords: ['kspcb', 'consent', 'cfe', 'dg', 'stp', 'discharge', 'valid'] }],
  ['Affidavit / Undertaking', { priority: 92, agentId: 'sana', domain: 'noc_clearance', keywords: ['affidavit', 'undertaking', 'noc', 'bescom', 'bwssb', 'pending', 'applied'] }],
  ['Form B Affidavit', { priority: 90, agentId: 'sana', domain: 'land_title', keywords: ['encumbrance', 'title', 'mortgage', 'completion', 'owner', 'litigation'] }],
  ['JDA Affidavit / Undertaking', { priority: 89, agentId: 'sana', domain: 'land_title', keywords: ['joint', 'share', 'owner', 'developer', 'allocation'] }],
  ['Section 3 Affidavit', { priority: 87, agentId: 'sana', domain: 'noc_clearance', keywords: ['ongoing', 'booking', 'marketing', 'prior'] }],
  // Tier 2: RERA Orders, Core Approvals & Land Title
  ['RERA Reply / Order', { priority: 86, agentId: 'sana', domain: 'noc_clearance', keywords: ['query', 'extension', 'penalty', 'notice', 'order', 'delay', 'corrigendum'] }],
  ['Plan Sanction Order', { priority: 85, agentId: 'sana', domain: 'noc_clearance', keywords: ['sanction', 'far', 'fsi', 'floors', 'units', 'road width', 'relinquishment'] }],
  ['Occupancy Certificate (OC)', { priority: 84, agentId: 'sana', domain: 'noc_clearance', keywords: ['occupancy', 'completion', 'partial', 'blocks', 'towers'] }],
  ['Commencement Certificate (CC)', { priority: 82, agentId: 'sana', domain: 'noc_clearance', keywords: ['commencement', 'plinth', 'foundation', 'sanction'] }],
  ['Building License', { priority: 81, agentId: 'sana', domain: 'noc_clearance', keywords: ['license', 'validity', 'floors', 'dwelling', 'condition'] }],
  ['Title Report / Legal Opinion', { priority: 80, agentId: 'sana', domain: 'land_title', keywords: ['title', 'litigation', 'mortgage', 'charge', 'encumbrance', 'survey', 'khata'] }],
  ['Joint Development / Sharing Agreement (JDA)', { priority: 79, agentId: 'sana', domain: 'land_title', keywords: ['ratio', 'share', 'revenue', 'area', 'landowner', 'mortgage', 'deposit'] }],
  ['Encumbrance Certificate (EC)', { priority: 78, agentId: 'sana', domain: 'land_title', keywords: ['form 15', 'form 16', 'nil', 'mortgage', 'bank', 'loan', 'charge'] }],
  ['Relinquishment / Gift / Partition Deed', { priority: 75, agentId: 'sana', domain: 'land_title', keywords: ['park', 'civic amenity', 'road widening', 'area', 'sqm'] }],
  ['Sale Deed', { priority: 73, agentId: 'sana', domain: 'land_title', keywords: ['vendor', 'purchaser', 'schedule', 'survey', 'consideration'] }],
  ['Land Conversion Order', { priority: 71, agentId: 'sana', domain: 'land_title', keywords: ['non-agricultural', 'residential', 'dc', 'condition', 'kharaab'] }],
  ['RERA Certificate', { priority: 70, agentId: 'sana', domain: 'noc_clearance', keywords: ['registration', 'valid', 'completion', 'approved'] }],
  // Tier 3: Buyer Agreements & Financial Clauses
  ['Agreement for Sale (ATS)', { priority: 88, agentId: 'simran', domain: 'finance_ats', keywords: ['possession', 'grace', 'force majeure', 'interest', 'forfeiture', 'cancellation', 'corpus', 'maintenance', 'escalation'] }],
  ['Allotment Letter', { priority: 74, agentId: 'simran', domain: 'finance_ats', keywords: ['booking', 'cancellation', 'forfeiture', 'payment', 'gst', 'possession'] }],
  ['Project Cost / Funding Estimate', { priority: 66, agentId: 'simran', domain: 'finance_ats', keywords: ['estimated cost', 'incurred', 'balance', 'form 1', 'form 2', 'form 3'] }],
]);

const SKIP_RERA_DOC_TYPES = new Set([
  'Income Tax Return (ITR)',
  'Balance Sheet',
  'Auditor Report',
  'Profit & Loss Statement',
  'Cash Flow Statement',
  'Director Report',
  'Financial Statement',
  'Payment / Fee Receipt',
  'Property Tax Receipt',
  'Water Tax / Bill',
  'Not Applicable / Not Available',
  BROKEN_FILE_LABEL,
]);

export function normalizeFactRow(raw = {}) {
  const verdictRaw = String(raw.verdict || 'INFO').trim().toUpperCase();
  const verdict = VALID_VERDICTS.has(verdictRaw) ? verdictRaw : 'INFO';
  const agentRaw = String(raw.agent_id || raw.agentId || 'sana').trim().toLowerCase();
  const agentId = VALID_AGENTS.has(agentRaw) ? agentRaw : 'sana';
  const sevNum = Math.max(1, Math.min(3, Math.round(Number(raw.severity) || (verdict === 'RISK' ? 3 : verdict === 'WATCH' || verdict === 'GOOD' ? 2 : 1))));
  const confNum = Number.isFinite(Number(raw.confidence))
    ? Math.max(0, Math.min(1, Math.round(Number(raw.confidence) * 100) / 100))
    : 0.85;

  const projectId = String(raw.project_id ?? raw.projectId ?? '').trim();
  const entityId = String(raw.entity_id ?? raw.entityId ?? 'project').trim() || 'project';
  const factKey = String(raw.fact_key ?? raw.factKey ?? 'general.insight')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_');
  const factId = String(raw.fact_id ?? raw.factId ?? '').trim() || makeFactId(projectId, entityId, factKey);

  let structuredJson = raw.structured_json ?? raw.structuredJson ?? '{}';
  if (typeof structuredJson !== 'string') {
    try {
      structuredJson = JSON.stringify(structuredJson);
    } catch {
      structuredJson = '{}';
    }
  }

  const proofImageRef = String(raw.proof_image_ref ?? raw.proofImageRef ?? '').trim();
  const proofWorthRaw = raw.proof_worth_showing ?? raw.proofWorthShowing;
  const proofWorth =
    typeof proofWorthRaw === 'boolean'
      ? proofWorthRaw
      : String(proofWorthRaw || '').toLowerCase() === 'true';

  const bboxFormatted = formatNormalizedBbox(raw.crop_bbox_norm ?? raw.cropBboxNorm);

  return {
    fact_id: factId,
    project_id: projectId,
    project_name: String(raw.project_name ?? raw.projectName ?? '').trim(),
    tier: String(raw.tier ?? '').trim().toLowerCase(),
    entity_type: String(raw.entity_type ?? raw.entityType ?? 'project').trim(),
    entity_id: entityId,
    entity_label: String(raw.entity_label ?? raw.entityLabel ?? '').trim(),
    agent_id: agentId,
    domain: String(raw.domain ?? 'noc_clearance').trim(),
    fact_key: factKey,
    question_intents: Array.isArray(raw.question_intents)
      ? raw.question_intents.join('|')
      : String(raw.question_intents ?? raw.questionIntents ?? '').trim(),
    verdict,
    severity: sevNum,
    confidence: confNum,
    structured_json: structuredJson,
    hud_headline: String(raw.hud_headline ?? raw.hudHeadline ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64),
    spoken_answer: String(raw.spoken_answer ?? raw.spokenAnswer ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
    buyer_verify_q: String(raw.buyer_verify_q ?? raw.buyerVerifyQ ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
    proof_worth_showing: proofWorth && Boolean(proofImageRef || bboxFormatted),
    source_type: String(raw.source_type ?? raw.sourceType ?? 'api_record').trim(),
    source_doc_id: String(raw.source_doc_id ?? raw.sourceDocId ?? '').trim(),
    source_page: raw.source_page !== undefined && raw.source_page !== '' ? Number(raw.source_page) || 1 : '',
    crop_bbox_norm: bboxFormatted,
    proof_excerpt: String(raw.proof_excerpt ?? raw.proofExcerpt ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
    proof_caption: String(raw.proof_caption ?? raw.proofCaption ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
    proof_image_ref: proofImageRef,
  };
}

export function formatIntelCsvRow(row) {
  const normalized = normalizeFactRow(row);
  return INTEL_CSV_HEADERS.map((col) => escapeCsvCell(normalized[col] ?? '')).join(',');
}

export function formatIntelCsv(rows) {
  const lines = [INTEL_CSV_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(formatIntelCsvRow(row));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function buildProjectIntelSummaries(rows = []) {
  const byProject = new Map();
  for (const rawRow of rows) {
    const row = normalizeFactRow(rawRow);
    if (!row.project_id) continue;
    let entry = byProject.get(row.project_id);
    if (!entry) {
      entry = {
        project_id: row.project_id,
        project_name: row.project_name,
        tier: row.tier,
        total_facts: 0,
        risk_count: 0,
        watch_count: 0,
        good_count: 0,
        info_count: 0,
        missing_count: 0,
        proof_crops_count: 0,
        geoFlags: [],
        vaastuRoomFlags: [],
        nocLegalFlags: [],
        siteFinanceFlags: [],
        rankedHeadlines: [],
      };
      byProject.set(row.project_id, entry);
    }

    entry.total_facts++;
    if (row.verdict === 'RISK') entry.risk_count++;
    else if (row.verdict === 'WATCH') entry.watch_count++;
    else if (row.verdict === 'GOOD') entry.good_count++;
    else if (row.verdict === 'MISSING') entry.missing_count++;
    else entry.info_count++;

    if (row.proof_image_ref) entry.proof_crops_count++;

    const tag = `[${row.verdict}] ${row.hud_headline}`;
    if (row.domain === 'geo_hazard' || row.domain === 'geo') entry.geoFlags.push(tag);
    else if (['vaastu', 'room_usability', 'floor_plan'].includes(row.domain)) entry.vaastuRoomFlags.push(tag);
    else if (['noc_clearance', 'land_title', 'noc_legal'].includes(row.domain)) entry.nocLegalFlags.push(tag);
    else entry.siteFinanceFlags.push(tag);

    const priorityScore =
      (row.verdict === 'RISK' ? 300 : row.verdict === 'WATCH' ? 200 : row.verdict === 'MISSING' ? 150 : row.verdict === 'GOOD' ? 100 : 50) +
      row.severity * 10 +
      (row.proof_image_ref ? 5 : 0);
    entry.rankedHeadlines.push({ score: priorityScore, text: `${row.agent_id.toUpperCase()}: ${tag}` });
  }

  const summaries = [];
  for (const entry of byProject.values()) {
    entry.rankedHeadlines.sort((a, b) => b.score - a.score);
    summaries.push({
      project_id: entry.project_id,
      project_name: entry.project_name,
      tier: entry.tier,
      total_facts: entry.total_facts,
      risk_count: entry.risk_count,
      watch_count: entry.watch_count,
      good_count: entry.good_count,
      info_count: entry.info_count,
      missing_count: entry.missing_count,
      proof_crops_count: entry.proof_crops_count,
      geo_flags: entry.geoFlags.slice(0, 5).join(' | '),
      vaastu_room_flags: entry.vaastuRoomFlags.slice(0, 6).join(' | '),
      noc_legal_flags: entry.nocLegalFlags.slice(0, 6).join(' | '),
      site_finance_flags: entry.siteFinanceFlags.slice(0, 5).join(' | '),
      top_headlines: entry.rankedHeadlines
        .slice(0, 5)
        .map((h) => h.text)
        .join(' || '),
    });
  }
  return summaries;
}

export function formatIntelSummaryCsv(rows = []) {
  const summaries = buildProjectIntelSummaries(rows);
  const lines = [INTEL_SUMMARY_CSV_HEADERS.join(',')];
  for (const s of summaries) {
    lines.push(INTEL_SUMMARY_CSV_HEADERS.map((col) => escapeCsvCell(s[col] ?? '')).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function decorateRowWithProofUrl(row) {
  const normalized = normalizeFactRow(row);
  let proofUrl = '';
  if (normalized.proof_image_ref) {
    const parts = normalized.proof_image_ref.split('/').filter(Boolean);
    const fileName = parts[parts.length - 1];
    const projectDir = parts.length >= 2 ? parts[parts.length - 2] : normalized.project_id;
    if (projectDir && fileName) {
      proofUrl = `/v1/intel/proofs/${encodeURIComponent(projectDir)}/${encodeURIComponent(fileName)}`;
    }
  }
  return {
    ...normalized,
    proofUrl,
  };
}

/**
 * Lists existing `agent-intelligence-*.csv` master reports (excluding `-summary-` files), newest first.
 */
export async function listIntelReportCsvs(reportsDir = path.resolve(process.cwd(), 'reports')) {
  if (!existsSync(reportsDir)) return [];
  const entries = await readdir(reportsDir, { withFileTypes: true });
  const reports = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.csv')) continue;
    if (entry.name.startsWith('agent-intelligence-summary-')) continue;
    if (!entry.name.startsWith('agent-intelligence-')) continue;
    const fullPath = path.join(reportsDir, entry.name);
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

/**
 * Loads previously extracted rows and completed project IDs from an `agent-intelligence-*.csv` report.
 */
export async function loadCompletedIntelFromCsv(csvPath) {
  if (!csvPath || !existsSync(csvPath)) {
    return {
      exists: false,
      completedProjectIds: new Set(),
      completedFactIds: new Set(),
      existingRows: [],
      endsWithNewline: true,
    };
  }
  const raw = await readFile(csvPath, 'utf8');
  if (!raw.trim()) {
    return {
      exists: false,
      completedProjectIds: new Set(),
      completedFactIds: new Set(),
      existingRows: [],
      endsWithNewline: true,
    };
  }
  const parsed = parseCsv(raw);
  if (parsed.length <= 1) {
    return {
      exists: true,
      completedProjectIds: new Set(),
      completedFactIds: new Set(),
      existingRows: [],
      endsWithNewline: raw.endsWith('\n') || raw.endsWith('\r'),
    };
  }

  const headers = parsed[0].map((h) => h.trim());
  const idxMap = new Map(headers.map((h, i) => [h, i]));
  const get = (cells, col) => {
    const idx = idxMap.get(col);
    return idx === undefined ? '' : cells[idx] ?? '';
  };

  const completedProjectIds = new Set();
  const completedFactIds = new Set();
  const existingRows = [];

  for (let i = 1; i < parsed.length; i++) {
    const cells = parsed[i];
    const projectId = get(cells, 'project_id').trim();
    if (!projectId) continue;
    const obj = {};
    for (const col of INTEL_CSV_HEADERS) {
      obj[col] = get(cells, col);
    }
    const row = normalizeFactRow(obj);
    if (completedFactIds.has(row.fact_id)) continue;
    completedFactIds.add(row.fact_id);
    completedProjectIds.add(projectId);
    existingRows.push(row);
  }

  return {
    exists: true,
    completedProjectIds,
    completedFactIds,
    existingRows,
    endsWithNewline: raw.endsWith('\n') || raw.endsWith('\r'),
  };
}

/**
 * Loads pre-scored `FLOOR_PLAN_GOOD_SINGLE` and bad/non-plan image IDs from the newest
 * `polygon-floor-plans-*.csv` or `projects-analysis-*.csv` report in `reportsDir` (if present).
 */
export async function loadFloorPlanQualityIndex(reportsDir = path.resolve(process.cwd(), 'reports')) {
  const goodByProject = new Map();
  const badImageIds = new Set();
  if (!existsSync(reportsDir)) return { goodByProject, badImageIds };

  const entries = await readdir(reportsDir, { withFileTypes: true });
  const candidates = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.csv')) continue;
    if (e.name.startsWith('polygon-floor-plans-') || e.name.startsWith('projects-analysis-')) {
      const full = path.join(reportsDir, e.name);
      const st = await stat(full);
      candidates.push({ full, mtimeMs: st.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) return { goodByProject, badImageIds };

  try {
    const raw = await readFile(candidates[0].full, 'utf8');
    const parsed = parseCsv(raw);
    if (parsed.length <= 1) return { goodByProject, badImageIds };
    const headers = parsed[0].map((h) => h.trim());
    const pIdx = headers.indexOf('project_id');
    const imgIdx = headers.indexOf('image_id');
    const opsIdx = headers.indexOf('ops_category');
    const statusIdx = headers.indexOf('status');
    for (let i = 1; i < parsed.length; i++) {
      const row = parsed[i];
      if (statusIdx >= 0 && row[statusIdx] !== 'ok') continue;
      const pid = row[pIdx]?.trim();
      const iid = row[imgIdx]?.trim();
      const ops = row[opsIdx]?.trim();
      if (!pid || !iid) continue;
      if (ops === 'FLOOR_PLAN_GOOD_SINGLE') {
        if (!goodByProject.has(pid)) goodByProject.set(pid, new Set());
        goodByProject.get(pid).add(iid);
      } else if (ops && ops !== 'FLOOR_PLAN_NEEDS_REVIEW') {
        badImageIds.add(iid);
      }
    }
  } catch {
    // Optional hint index — safe to ignore read errors.
  }
  return { goodByProject, badImageIds };
}

/**
 * Loads pre-classified RERA file types from the newest `rera-files-*.csv` in `reportsDir` (if present).
 */
export async function loadClassifiedReraIndex(reportsDir = path.resolve(process.cwd(), 'reports')) {
  const byDocId = new Map();
  if (!existsSync(reportsDir)) return byDocId;

  const entries = await readdir(reportsDir, { withFileTypes: true });
  const candidates = [];
  for (const e of entries) {
    if (e.isFile() && e.name.startsWith('rera-files-') && e.name.endsWith('.csv')) {
      const full = path.join(reportsDir, e.name);
      const st = await stat(full);
      candidates.push({ full, mtimeMs: st.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) return byDocId;

  try {
    const raw = await readFile(candidates[0].full, 'utf8');
    const parsed = parseCsv(raw);
    if (parsed.length <= 1) return byDocId;
    const headers = parsed[0].map((h) => h.trim());
    const docIdx = headers.indexOf('document_id');
    const grpIdx = headers.indexOf('category_group');
    const typeIdx = headers.indexOf('document_type');
    const statusIdx = headers.indexOf('status');
    for (let i = 1; i < parsed.length; i++) {
      const row = parsed[i];
      if (statusIdx >= 0 && row[statusIdx] !== 'ok') continue;
      const docId = row[docIdx]?.trim();
      const documentType = row[typeIdx]?.trim();
      const categoryGroup = row[grpIdx]?.trim();
      if (docId && documentType) {
        byDocId.set(docId, { categoryGroup, documentType });
      }
    }
  } catch {
    // Optional hint index.
  }
  return byDocId;
}

function parseLooseJson(text) {
  const clean = String(text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!clean) return null;
  try {
    return JSON.parse(clean);
  } catch {
    const startObj = clean.indexOf('{');
    const endObj = clean.lastIndexOf('}');
    if (startObj >= 0 && endObj > startObj) {
      try {
        return JSON.parse(clean.slice(startObj, endObj + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Default Gemini multimodal structured JSON caller using `@google/genai`.
 */
export function createGeminiJsonCaller({
  client,
  model = DEFAULT_INTEL_MODEL,
  fallbackModel = FALLBACK_INTEL_MODEL,
} = {}) {
  let activeModel = model;
  return async function callGeminiJson({ systemInstruction, parts }) {
    if (!client?.models?.generateContent) {
      throw new Error('Gemini client with models.generateContent is not configured (check GEMINI_API_KEY)');
    }

    const executeWithModel = async (targetModel) => {
      const contents = [
        {
          role: 'user',
          parts: parts.map((p) => {
            if (typeof p === 'string') return { text: p };
            if (p.text !== undefined) return { text: String(p.text) };
            if (p.bytes && p.mimeType) {
              return {
                inlineData: {
                  mimeType: p.mimeType,
                  data: Buffer.from(p.bytes).toString('base64'),
                },
              };
            }
            return p;
          }),
        },
      ];

      const response = await client.models.generateContent({
        model: targetModel,
        contents,
        config: {
          systemInstruction,
          temperature: 0.15,
          responseMimeType: 'application/json',
        },
      });

      const parsed = parseLooseJson(response.text);
      if (!parsed) {
        throw new Error(`Gemini returned non-JSON output for ${targetModel}`);
      }
      return {
        data: parsed,
        inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
        model: targetModel,
      };
    };

    return withRetries(async () => {
      try {
        return await executeWithModel(activeModel);
      } catch (err) {
        const { status } = extractErrorDetails(err);
        if (status === 404 && activeModel !== fallbackModel) {
          activeModel = fallbackModel;
          return executeWithModel(activeModel);
        }
        throw err;
      }
    });
  };
}

/**
 *Deterministic Site, Density, Parking, Loading & Timeline insights from Gruha project detail API.
 */
export function extractDeterministicSiteInsights({ projectId, projectName, tier, detail }) {
  const numeric = (v) => v === null || v === undefined || v === '' ? NaN : Number(v);
  const p = detail?.project || {};
  const rows = [];

  // 1. Density, Open Space & Scale (`sharon`)
  const flatsPerAcre = numeric(p.flats_per_acre);
  const openSpacePct = numeric(p.open_space_pct);
  const totalUnits = numeric(p.total_units);
  const totalTowers = numeric(p.total_towers);
  const maxFloors = numeric(p.total_floors_max);
  const landAreaAcres = Number(p.total_land_area_sqm) > 0 ? Math.round((Number(p.total_land_area_sqm) / 4046.856) * 100) / 100 : null;

  if (Number.isFinite(flatsPerAcre) || Number.isFinite(openSpacePct) || Number.isFinite(totalUnits)) {
    let verdict = 'INFO';
    let severity = 1;
    let headline = `${totalUnits || '?'} units${landAreaAcres ? ` on ${landAreaAcres} acres` : ''}`;
    let spoken = `${projectName} plans ${totalUnits || 'multiple'} homes${totalTowers ? ` across ${totalTowers} towers` : ''}${maxFloors ? ` (up to ${maxFloors} floors)` : ''}.`;
    let verifyQ = '';

    if (Number.isFinite(flatsPerAcre) && flatsPerAcre > 105) {
      verdict = flatsPerAcre > 130 ? 'RISK' : 'WATCH';
      severity = flatsPerAcre > 130 ? 3 : 2;
      headline = `High density: ${Math.round(flatsPerAcre)} homes/acre`;
      spoken = `${projectName} packs ${Math.round(flatsPerAcre)} homes per acre (${totalUnits || '?'} units${landAreaAcres ? ` on ${landAreaAcres} acres` : ''})${Number.isFinite(openSpacePct) ? `, despite ${openSpacePct}% stated open space` : ''}. High vertical density increases peak-hour lift wait times and clubhouse crowding.`;
      verifyQ = 'Check the passenger-plus-service lift count per tower core and clubhouse sqft per household.';
    } else if (Number.isFinite(flatsPerAcre) && flatsPerAcre > 0 && flatsPerAcre <= 78 && (!Number.isFinite(openSpacePct) || openSpacePct >= 72)) {
      verdict = 'GOOD';
      severity = 2;
      headline = `Low-density campus: ${Math.round(flatsPerAcre)} homes/acre`;
      spoken = `Standout spatial breathing room: ${projectName} keeps density down to ${Math.round(flatsPerAcre)} homes per acre${Number.isFinite(openSpacePct) ? ` with ${openSpacePct}% open space` : ''}${landAreaAcres ? ` across ${landAreaAcres} acres` : ''}, well spacious compared to typical 95–120 units/acre Bengaluru high-rises.`;
    } else if (Number.isFinite(openSpacePct) && openSpacePct >= 80) {
      verdict = 'GOOD';
      severity = 2;
      headline = `${openSpacePct}% open space (${Math.round(flatsPerAcre || 0) || '?'} units/acre)`.slice(0, 48);
      spoken = `${projectName} preserves ${openSpacePct}% open ground space${Number.isFinite(flatsPerAcre) ? ` at ${Math.round(flatsPerAcre)} homes per acre` : ''}${maxFloors ? ` by building vertically to ${maxFloors} floors` : ''}, leaving generous central landscaping and setback ventilation.`;
    }

    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_metrics',
        entity_label: 'Master Plan Scale & Density',
        agent_id: 'sharon',
        domain: 'master_plan',
        fact_key: 'site.density_and_open_space',
        question_intents: 'density|crowded|open space|units per acre|land area|towers|floors|lifts|breathing room',
        verdict,
        severity,
        confidence: 0.98,
        structured_json: {
          total_units: Number.isFinite(totalUnits) ? totalUnits : null,
          land_area_acres: landAreaAcres,
          flats_per_acre: Number.isFinite(flatsPerAcre) ? flatsPerAcre : null,
          open_space_pct: Number.isFinite(openSpacePct) ? openSpacePct : null,
          total_towers: Number.isFinite(totalTowers) ? totalTowers : null,
          max_floors: Number.isFinite(maxFloors) ? maxFloors : null,
        },
        hud_headline: headline,
        spoken_answer: spoken,
        buyer_verify_q: verifyQ,
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  // 2. Covered Parking & Super-Built-Up Loading Efficiency (`simran`)
  const coveredParking = numeric(p.total_parking_covered);
  const openParking = numeric(p.total_parking_open) || 0;
  const loadingPct = numeric(p.loading_factor_pct);
  const parkingPerUnit =
    Number.isFinite(coveredParking) && Number.isFinite(totalUnits) && totalUnits > 0
      ? Math.round((coveredParking / totalUnits) * 100) / 100
      : null;

  if (parkingPerUnit !== null || Number.isFinite(loadingPct)) {
    let verdict = 'INFO';
    let severity = 1;
    let headline = parkingPerUnit !== null ? `${parkingPerUnit} covered parkings/unit` : `${loadingPct}% loading factor`;
    let spoken = '';
    let verifyQ = '';

    if ((parkingPerUnit !== null && parkingPerUnit < 1.0) || (Number.isFinite(loadingPct) && loadingPct > 33)) {
      verdict = parkingPerUnit !== null && parkingPerUnit < 0.85 ? 'RISK' : 'WATCH';
      severity = verdict === 'RISK' ? 3 : 2;
      headline =
        parkingPerUnit !== null && parkingPerUnit < 1.0
          ? `Covered parking shortfall (${parkingPerUnit}/unit)`
          : `High ${loadingPct}% super-area loading`;
      spoken = [
        parkingPerUnit !== null
          ? `RERA records list ${coveredParking} covered car parks for ${totalUnits} units (${parkingPerUnit} per home)${openParking ? ` plus ${openParking} open bays` : ''}.`
          : '',
        Number.isFinite(loadingPct)
          ? `Average super-built-up loading is ${loadingPct}%, meaning buyers pay for a larger common-area share relative to usable RERA carpet area.`
          : '',
      ]
        .filter(Boolean)
        .join(' ');
      verifyQ = 'Confirm in the cost sheet whether a covered basement parking bay is guaranteed for your BHK tier and compare price per RERA carpet sqft.';
    } else if ((parkingPerUnit !== null && parkingPerUnit >= 1.1) || (Number.isFinite(loadingPct) && loadingPct > 0 && loadingPct <= 26)) {
      verdict = 'GOOD';
      severity = 2;
      headline =
        Number.isFinite(loadingPct) && loadingPct <= 26
          ? `Efficient ${loadingPct}% carpet loading`
          : `${parkingPerUnit} covered parkings per unit`;
      spoken = [
        parkingPerUnit !== null
          ? `${projectName} provisions ${coveredParking} covered parking slots across ${totalUnits} homes (${parkingPerUnit} per unit), leaving buffer for two-car 3/4 BHK households and visitors.`
          : '',
        Number.isFinite(loadingPct) ? `Super-built-up loading sits at ${loadingPct}%.` : '',
      ]
        .filter(Boolean)
        .join(' ');
    } else {
      spoken = [
        parkingPerUnit !== null ? `${coveredParking} covered car parks are provisioned for ${totalUnits} units (${parkingPerUnit} per home).` : '',
        Number.isFinite(loadingPct) ? `Project super-built-up loading averages ${loadingPct}%.` : '',
      ]
        .filter(Boolean)
        .join(' ');
    }

    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_metrics',
        entity_label: 'Parking & Carpet Efficiency',
        agent_id: 'simran',
        domain: 'finance_ats',
        fact_key: 'site.parking_and_loading',
        question_intents: 'parking|covered parking|visitor parking|loading|carpet area|super built up|value',
        verdict,
        severity,
        confidence: 0.97,
        structured_json: {
          covered_parking: Number.isFinite(coveredParking) ? coveredParking : null,
          open_parking: openParking,
          covered_parking_per_unit: parkingPerUnit,
          loading_factor_pct: Number.isFinite(loadingPct) ? loadingPct : null,
        },
        hud_headline: headline,
        spoken_answer: spoken,
        buyer_verify_q: verifyQ,
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  // 3. RERA Possession Revision & Joint Development Structure (`sana`)
  const isJda = Boolean(p.is_joint_development);
  const committedDate = p.possession_date_committed || null;
  const revisedDate = p.possession_date_revised || null;
  const expectedDate = p.expected_possession_date || revisedDate || committedDate || null;
  const ccObtained = Boolean(p.completion_certificate_obtained);
  const reraNo = p.rera_registration_number || p.rera_number || null;

  if (reraNo || isJda || committedDate || expectedDate) {
    const hasDelayRevision = Boolean(committedDate && revisedDate && revisedDate > committedDate);
    let verdict = hasDelayRevision ? 'RISK' : isJda ? 'WATCH' : ccObtained ? 'GOOD' : 'INFO';
    let severity = hasDelayRevision ? 3 : isJda || ccObtained ? 2 : 1;
    let headline = hasDelayRevision
      ? `Possession revised to ${revisedDate}`
      : ccObtained
        ? 'Completion Certificate obtained'
        : isJda
          ? `Joint Development (Possession ${expectedDate || 'TBD'})`.slice(0, 48)
          : `RERA Possession: ${expectedDate || 'Registered'}`.slice(0, 48);

    const parts = [];
    if (reraNo) parts.push(`RERA registration ${reraNo} is on file.`);
    if (hasDelayRevision) {
      parts.push(`Note that the committed possession date shifted from ${committedDate} to ${revisedDate}.`);
    } else if (expectedDate) {
      parts.push(`RERA committed completion/possession is ${expectedDate}${ccObtained ? ' and Completion Certificate is marked obtained' : ''}.`);
    }
    if (isJda) {
      parts.push('This is a Joint Development (JDA) project between landowner(s) and promoter, so verifying that your exact unit falls in the developer allocation share is essential.');
    }

    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_rera_meta',
        entity_label: 'RERA Registration & JDA Structure',
        agent_id: 'sana',
        domain: 'land_title',
        fact_key: 'legal.rera_and_jda_status',
        question_intents: 'rera|possession date|delay|joint development|jda|landowner share|completion',
        verdict,
        severity,
        confidence: 0.96,
        structured_json: {
          rera_number: reraNo,
          is_joint_development: isJda,
          possession_committed: committedDate,
          possession_revised: revisedDate,
          expected_possession: expectedDate,
          completion_certificate_obtained: ccObtained,
        },
        hud_headline: headline,
        spoken_answer: parts.join(' '),
        buyer_verify_q: isJda
          ? 'Ask for the signed JDA Sharing Agreement schedule confirming your selected flat number belongs to the Developer Share (or has landowner GPA sign-off).'
          : hasDelayRevision
            ? 'Review the RERA extension order to verify the reason for the revised completion timeline and current milestone progress.'
            : '',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  return rows;
}

const FLOOR_PLAN_SYSTEM_PROMPT = `You are Ananya, Gruha's Principal Residential Architect & Vaastu Specialist.
Inspect the provided apartment/villa unit floor plan image and extract truthful, buyer-critical insights WITH exact normalized bounding boxes [ymin, xmin, ymax, xmax] on a 0..1000 scale for visual proof cropping.

CRITICAL RULES:
1. COMPASS CHECK FIRST: Look carefully for a printed North arrow / compass rose on the drawing.
   - If NO compass/North arrow is visible on the image, set "compass_present": false and DO NOT guess cardinal directions (NE/SW/SE/NW)! Instead emit ONE Vaastu finding with fact_key "vaastu.compass_verified", verdict "MISSING", proof_worth_showing: false, explaining that cardinal orientation isn't printed on this unit sheet, AND still extract room dimension & usability findings!
   - If a compass IS visible, note which direction North points on the sheet (e.g. "top", "top-right", "left", "bottom") and compute true cardinal quadrants (NE=Ishanya, SE=Agneya, SW=Nairutya, NW=Vayavya, Center=Brahmasthana) relative to that North arrow!
2. EXTRAORDINARY SIGNALS TO CHECK (emit up to 4 distinct findings):
   - "vaastu.washroom_placement" (domain: "vaastu"): Are any toilets/washrooms placed in North-East (Ishanya) or exact center (Brahmasthana)? If yes -> verdict "RISK" (sev 3). If in SW -> "WATCH" (sev 2). If cleanly tucked in NW/W/S/SE -> "GOOD" (sev 2). Bounding box MUST frame the offending/compliant toilet(s) clearly with room label!
   - "vaastu.kitchen_and_entry" (domain: "vaastu"): Check Kitchen quadrant (SE Agneya = ideal GOOD, NW Vayavya = acceptable GOOD, NE or SW = RISK/WATCH) + Main Entrance / Master Bedroom SW quadrant. Bounding box frames the kitchen & entry label.
   - "room.bedroom_ergonomics" (domain: "room_usability"): Read the exact printed room dimensions (e.g. "11'0\\" x 13'6\\"" or "3.35 x 4.10 m"). Flag cramped Master Bedroom (<10'6" width or <120 sqft -> WATCH/RISK) or tight secondary bedroom (<9'6" width -> WATCH), or highlight genuinely spacious bedrooms (>=11'6" x 13'6" or walk-in dresser -> GOOD). Bounding box MUST frame the bedroom with its printed dimension text legible!
   - "room.living_balcony_ventilation" (domain: "room_usability"): Check balcony depth (<4'0" narrow standing ledge -> WATCH; >=4'9" deep sit-out deck -> GOOD), foyer privacy (main door opening directly into bedroom doors/dining without foyer -> WATCH, dedicated foyer -> GOOD), and cross-ventilation / windowless toilets. Bounding box frames the balcony/foyer/living zone.
3. VISUAL PROOF QUALITY GATE:
   - Set "proof_worth_showing": true ONLY when the cropped bounding box [ymin, xmin, ymax, xmax] (0..1000 integers) clearly shows legible room labels/dimensions/walls that visually prove your claim to a homebuyer.
   - Make bounding boxes generous enough (typically 180..450 units wide/tall) to include the room walls, room title, and dimension callout together.
4. Keep "hud_headline" <= 48 characters, punchy, and specific (e.g., "Toilet in NE quadrant (Vaastu clash)" or "Generous 12'x15' Master Bedroom").
5. Keep "spoken_answer" 2 concise sentences quoting exact printed dimensions/quadrants.

Return JSON matching:
{
  "compass_present": boolean,
  "north_points_to": "string or null",
  "findings": [
    {
      "fact_key": "vaastu.washroom_placement | vaastu.kitchen_and_entry | vaastu.compass_verified | room.bedroom_ergonomics | room.living_balcony_ventilation",
      "domain": "vaastu | room_usability",
      "question_intents": "pipe|separated|buyer|keywords",
      "verdict": "GOOD | WATCH | RISK | INFO | MISSING",
      "severity": 1 | 2 | 3,
      "confidence": 0.0,
      "structured_data": {},
      "hud_headline": "string <= 48 chars",
      "spoken_answer": "2-3 grounded sentences",
      "buyer_verify_q": "string (empty if GOOD)",
      "proof_worth_showing": boolean,
      "bbox_norm": [ymin, xmin, ymax, xmax],
      "proof_excerpt": "exact printed label/dimension inside box",
      "proof_caption": "customer-facing caption under proof image"
    }
  ]
}`;

const MASTER_PLAN_SYSTEM_PROMPT = `You are Sharon, Gruha's Master-Plan & Site Livability Specialist.
Inspect this residential project's Master Plan / Site Layout image and extract 1 to 2 high-value spatial livability insights WITH normalized bounding boxes [ymin, xmin, ymax, xmax] (0..1000 scale) for customer proof crops.

LOOK SPECIFICALLY FOR:
1. "site.stp_transformer_location" (domain: "master_plan"): Locate the STP (Sewage Treatment Plant), OWC (Organic Waste Converter), Transformer Yard, or DG Yard in the legend/layout. Flag WATCH or RISK if placed directly next to a residential tower ground floor, kids' play area, or main arrival court; mark GOOD if isolated in a basement/service corner away from habitable units.
2. "site.entry_exit_and_amenities" (domain: "master_plan"): Evaluate main vehicular entry/exit ramps (perimeter traffic-free podium vs surface driveway cutting across central park), fire-tender driveway loop, or standout central park/clubhouse zoning.

Only set "proof_worth_showing": true with a [ymin, xmin, ymax, xmax] bbox (0..1000) when the crop clearly shows the labeled Master Plan zone/legend callout!

Return JSON:
{
  "findings": [
    {
      "fact_key": "site.stp_transformer_location | site.entry_exit_and_amenities",
      "domain": "master_plan",
      "question_intents": "stp|smell|transformer|noise|master plan|podium|vehicular|kids safety|entry gate",
      "verdict": "GOOD | WATCH | RISK | INFO",
      "severity": 1 | 2 | 3,
      "confidence": 0.0,
      "structured_data": {},
      "hud_headline": "string <= 48 chars",
      "spoken_answer": "2-3 grounded sentences",
      "buyer_verify_q": "string",
      "proof_worth_showing": boolean,
      "bbox_norm": [ymin, xmin, ymax, xmax],
      "proof_excerpt": "exact label visible in crop",
      "proof_caption": "customer-facing caption"
    }
  ]
}`;

const RERA_DOC_SYSTEM_PROMPT = `You are Sana (Gruha's Legal & RERA Approvals Specialist) and Simran (Financial & Buyer Agreement Specialist).
You are inspecting official RERA-uploaded document page(s) for a real estate project. Extract 1 or 2 extraordinary, truthful buyer-critical findings WITH exact visual proof location so we can crop the official clause/stamp/table as customer proof!

WHAT MAKES A FINDING EXTRAORDINARY (DO NOT EMIT BLAND BOILERPLATE):
- AFFIDAVIT-IN-LIEU OF NOC TRAP: Developers often upload a self-sworn Affidavit/Undertaking saying "We have applied for BESCOM/BWSSB/Fire NOC and will submit it later" instead of an actual granted NOC! Flag this immediately as verdict "RISK" (or "WATCH"), quoting the exact affidavit undertaking!
- WATER REALITY (BWSSB): Does the water NOC grant actual municipal pipe supply ("GOOD"), or does it explicitly state "No municipal water supply available right now / rely on treated STP water / borewell / own arrangements" ("RISK" or "WATCH")?
- ELECTRICITY (BESCOM): Does it grant permanent power sanction (quote kVA/MW load and conditions like builder installing 11kV/66kV substation/transformer at own cost), or is it only temporary construction power / expired / affidavit?
- FIRE & AIRPORT HEIGHT NOC: Compare sanctioned building height (meters / AMSL / floors) and NOC expiry date against the project's actual max floors and timeline! Flag mismatches or expired validity as "RISK"; clean clearance covering full height as "GOOD".
- LAND TITLE / EC / FORM-B / JDA: Check for disclosed bank project-loan mortgages/charges on the land, ongoing civil/revenue court litigations, survey numbers, or Joint Development landowner vs developer revenue/unit sharing percentages!
- RERA ORDERS / REPLIES: Flag authority show-cause notices, extension orders, penalty orders, or unanswered RERA queries!
- AGREEMENT FOR SALE (ATS) / ALLOTMENT (agent_id="simran", domain="finance_ats"): Check possession grace period (>6 months = WATCH/RISK), delay interest parity (RERA SBI MCLR+2%), cancellation forfeiture (>10% or hefty fixed booking forfeiture = WATCH/RISK), and extra corpus/clubhouse/BESCOM-BWSSB infrastructure charges!

VISUAL PROOF CROPPING RULES:
- Each provided page image is labeled with its exact 1-indexed "page_number".
- Set "proof_worth_showing": true when a page image contains the decisive paragraph, table row, validity date, sanctioned height/load figure, or government seal/signature proving the finding!
- Provide BOTH:
  1. "source_page": exact 1-indexed page number of that image,
  2. "bbox_norm": [ymin, xmin, ymax, xmax] on 0..1000 scale framing that paragraph/table/stamp generously (at least 140 units tall and 350 units wide so full lines are readable),
  3. "proof_excerpt": verbatim 8-to-18 word substring copied EXACTLY as printed inside that paragraph (used for sub-pixel PDF text search lock-on!).

Return JSON:
{
  "findings": [
    {
      "agent_id": "sana | simran",
      "domain": "noc_clearance | land_title | finance_ats",
      "fact_key": "short.canonical_slug (e.g. noc.electricity_bescom, noc.water_bwssb, noc.fire_safety, noc.airport_height, noc.environment_ec, legal.title_encumbrance, legal.jda_share, legal.rera_order, finance.ats_possession_grace, finance.ats_cancellation_charges)",
      "question_intents": "pipe|separated|buyer|search|terms",
      "verdict": "GOOD | WATCH | RISK | INFO",
      "severity": 1 | 2 | 3,
      "confidence": 0.0,
      "structured_data": {},
      "hud_headline": "string <= 48 chars",
      "spoken_answer": "2-3 crisp sentences quoting exact numbers, dates, or authorities",
      "buyer_verify_q": "actionable verification question for builder/lawyer (empty if GOOD)",
      "proof_worth_showing": boolean,
      "source_page": 1,
      "bbox_norm": [ymin, xmin, ymax, xmax],
      "proof_excerpt": "exact verbatim text snippet from the page",
      "proof_caption": "clear customer-facing caption explaining what the cropped document proof shows"
    }
  ]
}`;

function selectFloorPlansForProject({ detail, projectId, rootOrigin, goodByProject, badImageIds, maxPlans = 3 }) {
  const goodSet = goodByProject.get(projectId) || new Set();
  const candidates = [];
  const seenImageIds = new Set();

  const addCandidate = ({ imageId, label, rawUrl, mimeType, unitMeta = null, basePriority = 0 }) => {
    if (!imageId || !rawUrl || seenImageIds.has(imageId)) return;
    if (badImageIds.has(imageId)) return;
    const normMime = String(mimeType || 'image/png').split(';')[0].trim().toLowerCase();
    if (!IMAGE_MIME_TYPES.has(normMime)) return;
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, rootOrigin);
    } catch {
      return;
    }
    if (parsedUrl.origin !== rootOrigin || parsedUrl.pathname !== '/api/public/images') return;

    seenImageIds.add(imageId);
    const isVerifiedGood = goodSet.has(imageId);
    candidates.push({
      imageId,
      label,
      mimeType: normMime,
      sourceUrl: parsedUrl,
      unitMeta,
      priority: basePriority + (isVerifiedGood ? 100 : 0),
    });
  };

  for (const unit of detail?.unit_types ?? []) {
    const media = unit?.floor_plan_media;
    if (!media) continue;
    const carpetSqft = Number(unit.carpet_area_sqm) > 0 ? Math.round(Number(unit.carpet_area_sqm) * 10.7639) : null;
    const sbaSqft = Number(unit.super_built_up_area_sqm) > 0 ? Math.round(Number(unit.super_built_up_area_sqm) * 10.7639) : null;
    const labelParts = [
      unit.unit_type_name || unit.configuration || (unit.bedroom_count ? `${unit.bedroom_count} BHK` : 'Unit Plan'),
      sbaSqft ? `${sbaSqft} sqft SBA` : carpetSqft ? `${carpetSqft} sqft Carpet` : '',
      unit.unit_primary_facing ? `${unit.unit_primary_facing}-facing` : '',
    ].filter(Boolean);

    addCandidate({
      imageId: media.floor_plan_image_id,
      label: labelParts.join(' · '),
      rawUrl: media.floor_plan_image_signed_url ?? media.floor_plan_image_url,
      mimeType: media.floor_plan_image_content_type ?? 'image/png',
      unitMeta: {
        unit_type_id: unit.unit_type_id,
        configuration: unit.configuration,
        bedroom_count: unit.bedroom_count,
        bathroom_count: unit.bathroom_count,
        carpet_sqft: carpetSqft,
        sba_sqft: sbaSqft,
        primary_facing: unit.unit_primary_facing,
        foyer: unit.foyer,
        balcony_count: unit.balcony_count,
      },
      basePriority: 50,
    });
  }

  for (const img of detail?.project?.floor_plan_images ?? detail?.floor_plan_images ?? []) {
    const id = img?.project_image_id ?? img?.document_id;
    addCandidate({
      imageId: id,
      label: `Floor Plan (${String(id || '').slice(0, 8)})`,
      rawUrl: img?.signed_url ?? img?.presigned_url ?? img?.signedUrl,
      mimeType: img?.content_type,
      basePriority: 20,
    });
  }

  candidates.sort((a, b) => b.priority - a.priority);
  return candidates.slice(0, Math.max(0, maxPlans));
}

function findMasterPlanAsset({ detail, reraFiles, classifiedReraIndex, rootOrigin }) {
  const p = detail?.project || {};

  const tryBuildUrl = (raw) => {
    if (!raw) return null;
    try {
      const u = new URL(raw, rootOrigin);
      return u.origin === rootOrigin && u.pathname === '/api/public/images' ? u : null;
    } catch {
      return null;
    }
  };

  for (const img of p.project_images ?? detail?.project_images ?? []) {
    if (!img || !/master_plan/i.test(String(img.image_type ?? ''))) continue;
    const normMime = String(img.content_type || '').split(';')[0].trim().toLowerCase();
    if (!IMAGE_MIME_TYPES.has(normMime)) continue;
    const u = tryBuildUrl(img.signed_url ?? img.presigned_url ?? img.signedUrl);
    if (u) {
      return {
        id: img.project_image_id ?? img.document_id ?? 'master_plan',
        label: 'Project Master Plan',
        mimeType: normMime,
        sourceUrl: u,
      };
    }
  }

  const directMasterUrl = tryBuildUrl(p.master_plan_image_signed_url ?? p.master_plan_image_url);
  if (directMasterUrl) {
    return {
      id: p.master_plan_image_id || 'master_plan',
      label: 'Project Master Plan',
      mimeType: 'image/png',
      sourceUrl: directMasterUrl,
    };
  }

  for (const f of reraFiles) {
    const pre = classifiedReraIndex.get(f.documentId);
    const rule = pre || classifyReraByFilename(f.documentLabel, { contentType: f.contentType, fileSizeBytes: f.fileSizeBytes, source: f.source });
    if (rule?.documentType === 'Master Plan' || rule?.documentType === 'STP Drawing / Report') {
      return {
        id: f.documentId,
        label: f.documentLabel.replace(/^RERA\s*:\s*/i, ''),
        mimeType: f.contentType,
        sourceUrl: f.sourceUrl,
      };
    }
  }

  return null;
}

function selectReraDocumentsForDeepInspection({ reraFiles, classifiedReraIndex, maxDocs = 8 }) {
  const enriched = [];
  const presentDocTypes = new Set();

  for (const file of reraFiles) {
    const indexed = classifiedReraIndex.get(file.documentId);
    const classified =
      indexed ||
      classifyReraByFilename(file.documentLabel, {
        contentType: file.contentType,
        fileSizeBytes: file.fileSizeBytes,
        source: file.source,
      });
    const documentType = classified?.documentType || 'Other / Uncategorized';
    const categoryGroup = classified?.categoryGroup || 'Other / Uncategorized';
    presentDocTypes.add(documentType);

    if (SKIP_RERA_DOC_TYPES.has(documentType)) continue;
    if (file.fileSizeBytes !== null && file.fileSizeBytes < 256) continue;
    if (file.contentType !== 'application/pdf' && !IMAGE_MIME_TYPES.has(file.contentType)) continue;

    let meta = RERA_DOC_PRIORITY.get(documentType);
    // Boost affidavits that explicitly mention BESCOM/BWSSB/NOC/Fire/JDA in their filename!
    const cleanLabel = file.documentLabel.replace(/^RERA\s*:\s*/i, '').trim();
    let bonus = 0;
    if (/\b(bescom|bwssb|noc|fire|airport|aai|hal|ec|mortgage|litigation|ats|sale_agreement|rera_reply)\b/i.test(cleanLabel)) {
      bonus += 7;
    }
    if (!meta && /\b(noc|clearance|approval|sanction|affidavit|agreement|title|deed)\b/i.test(cleanLabel)) {
      meta = { priority: 68, agentId: 'sana', domain: 'noc_clearance', keywords: ['noc', 'valid', 'approval', 'condition'] };
    }
    if (!meta) continue;

    enriched.push({
      ...file,
      cleanLabel,
      documentType,
      categoryGroup,
      priority: meta.priority + bonus,
      defaultAgentId: meta.agentId,
      defaultDomain: meta.domain,
      keywords: meta.keywords,
    });
  }

  enriched.sort((a, b) => b.priority - a.priority);

  // Avoid picking 5 duplicate Sale Deeds when other NOC categories exist: allow at most 2 per documentType in pass 1.
  const selected = [];
  const countByType = new Map();
  for (const doc of enriched) {
    if (selected.length >= maxDocs) break;
    const seenCount = countByType.get(doc.documentType) || 0;
    const capForType = doc.documentType === 'Affidavit / Undertaking' ? 2 : 1;
    if (seenCount >= capForType) continue;
    countByType.set(doc.documentType, seenCount + 1);
    selected.push(doc);
  }
  if (selected.length < maxDocs) {
    for (const doc of enriched) {
      if (selected.length >= maxDocs) break;
      if (!selected.includes(doc)) selected.push(doc);
    }
  }

  return { selected, presentDocTypes, totalReraFiles: reraFiles.length };
}

function buildMissingCriticalNocRows({ projectId, projectName, tier, presentDocTypes, reraFiles }) {
  if (reraFiles.length === 0) return [];
  const rows = [];
  const allLabels = reraFiles.map((f) => f.documentLabel).join(' | ');

  const hasWaterDoc =
    presentDocTypes.has('Water & Sewage NOC (BWSSB)') || /\b(bwssb|water[ _]?noc|kuwsdb)\b/i.test(allLabels);
  if (!hasWaterDoc) {
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'document',
        entity_id: 'missing_water_noc',
        entity_label: 'Water Supply / BWSSB NOC Check',
        agent_id: 'sana',
        domain: 'noc_clearance',
        fact_key: 'noc.water_bwssb_missing',
        question_intents: 'water|bwssb|cauvery water|borewell|tanker|water noc|sewage',
        verdict: 'WATCH',
        severity: 2,
        confidence: 0.9,
        structured_json: { total_rera_docs_checked: reraFiles.length, water_noc_found: false },
        hud_headline: 'No BWSSB / Water NOC in RERA filings',
        spoken_answer: `Across ${reraFiles.length} RERA documents filed for ${projectName}, no BWSSB or municipal Water Supply NOC is uploaded. Many peripheral Bengaluru projects rely on borewells, STP-treated flush water, and private tankers until municipal lines reach the corridor.`,
        buyer_verify_q: 'Ask the developer for written clarity on domestic potable water source (BWSSB sanction vs borewell/tanker dependency).',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  const hasPowerDoc =
    presentDocTypes.has('Electricity NOC (BESCOM)') || /\b(bescom|kptcl|electricity[ _]?noc|power[ _]?noc)\b/i.test(allLabels);
  if (!hasPowerDoc) {
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'document',
        entity_id: 'missing_power_noc',
        entity_label: 'Electricity / BESCOM NOC Check',
        agent_id: 'sana',
        domain: 'noc_clearance',
        fact_key: 'noc.electricity_bescom_missing',
        question_intents: 'bescom|electricity noc|power sanction|transformer|utility approval',
        verdict: 'WATCH',
        severity: 2,
        confidence: 0.9,
        structured_json: { total_rera_docs_checked: reraFiles.length, bescom_noc_found: false },
        hud_headline: 'No BESCOM NOC found in RERA uploads',
        spoken_answer: `No BESCOM permanent power NOC was detected among the ${reraFiles.length} RERA documents uploaded for ${projectName}. Confirm whether permanent grid load sanction is granted or still at application stage.`,
        buyer_verify_q: 'Request a copy of the BESCOM load feasibility / NOC letter before signing the Agreement for Sale.',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  return rows;
}

/**
 * Coordinates Phase 1 Multi-Agent Intelligence extraction & visual proof cropping
 * across Gruha projects, persisting incremental CSV + rollup summary CSV + proof PNGs.
 */
export function createProjectIntelAnalyzer({
  origin = defaultOrigin(),
  client,
  fetchImpl = fetch,
  geminiCaller = null,
  geoAnalyzer = analyzeProjectGeoHazards,
  reportsDir = path.resolve(process.cwd(), 'reports'),
  requestDelayMs = 200,
  cookie,
  verbose = true,
} = {}) {
  const root = new URL(origin);
  const jobs = new Map();
  const callGeminiJson = geminiCaller || createGeminiJsonCaller({ client });

  const log = (msg) => {
    if (verbose) console.log(`[intel] ${msg}`);
  };
  const logError = (msg) => {
    if (verbose) console.error(`[intel] ${msg}`);
  };

  function prune() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) {
        jobs.delete(id);
      }
    }
  }

  async function fetchProjectDetailFull(projectId, activeCookie) {
    const url = new URL(`/api/public/projects/${encodeURIComponent(projectId)}`, root);
    url.searchParams.set('unit_limit', '50');
    url.searchParams.set('unit_offset', '0');
    const response = await withRetries(async () => {
      let res;
      try {
        res = await fetchImpl(url, {
          headers: buildGruhaHeaders({ accept: 'application/json' }, activeCookie),
          signal: AbortSignal.timeout(30000),
        });
      } catch {
        throw makeHttpError('Gruha project detail transport failed', 503);
      }
      if (!res.ok) {
        const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers?.get?.('retry-after')) : 0;
        throw makeHttpError(`Gruha project detail API returned HTTP ${res.status}`, res.status, retryAfterMs);
      }
      return res;
    });
    const rateLimit = parseRateLimitHeader(response.headers?.get?.('ratelimit'));
    const detail = await response.json();
    return { detail, rateLimit };
  }

  async function downloadProtectedAsset({ sourceUrl, mimeType, projectId, assetId, refreshType = 'project' }, activeCookie, allowRefresh = true) {
    const { response, bytes: downloadedBytes } = await withRetries(async () => {
      let res;
      try {
        res = await fetchImpl(sourceUrl, {
          headers: buildGruhaHeaders(
            { origin: root.origin, referer: `${root.origin}/`, accept: mimeType || '*/*' },
            activeCookie,
          ),
          signal: AbortSignal.timeout(30000),
        });
      } catch {
        throw makeHttpError('Asset download transport failed', 503);
      }
      if (res.status === 429 || res.status >= 500) {
        throw makeHttpError(`Asset download returned HTTP ${res.status}`, res.status, parseRetryAfterMs(res.headers?.get?.('retry-after')));
      }
      if (!res.ok) return { response: res, bytes: null };
      if (Number(res.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) throw makeHttpError('Asset exceeds 25 MiB download limit', 413);
      let bytes;
      try {
        bytes = Buffer.from(await res.arrayBuffer());
      } catch {
        throw makeHttpError('Asset download body interrupted', 503);
      }
      if (bytes.length > MAX_DOWNLOAD_BYTES) throw makeHttpError('Asset exceeds 25 MiB download limit', 413);
      return { response: res, bytes };
    });

    if (response.status === 403 && allowRefresh && projectId) {
      if (refreshType === 'rera') {
        const refreshed = await fetchGruhaProjectReraFiles(projectId, { origin, cookie: activeCookie, fetchImpl });
        const hit = refreshed.files.find((f) => f.documentId === assetId);
        if (hit) {
          return downloadProtectedAsset(
            { sourceUrl: hit.sourceUrl, mimeType: hit.contentType, projectId, assetId, refreshType },
            activeCookie,
            false,
          );
        }
      } else {
        const { detail } = await fetchProjectDetailFull(projectId, activeCookie);
        const candidates = [
          { project_image_id: detail?.project?.master_plan_image_id || 'master_plan', signed_url: detail?.project?.master_plan_image_signed_url },
          ...(detail?.project?.project_images ?? detail?.project_images ?? []),
          ...(detail?.project?.floor_plan_images ?? detail?.floor_plan_images ?? []),
          ...(detail?.unit_types ?? []).map((u) => ({
            project_image_id: u?.floor_plan_media?.floor_plan_image_id,
            signed_url: u?.floor_plan_media?.floor_plan_image_signed_url,
            content_type: u?.floor_plan_media?.floor_plan_image_content_type,
          })),
        ];
        const hit = candidates.find((c) => (c?.project_image_id ?? c?.document_id) === assetId);
        const freshUrl = hit?.signed_url ?? hit?.presigned_url ?? hit?.signedUrl;
        if (freshUrl) {
          return downloadProtectedAsset(
            { sourceUrl: new URL(freshUrl, root), mimeType: hit.content_type || mimeType, projectId, assetId, refreshType },
            activeCookie,
            false,
          );
        }
      }
      throw makeHttpError(`Signed Gruha asset URL expired for ${assetId}`, 403);
    }

    if (!response.ok) {
      const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers?.get?.('retry-after')) : 0;
      throw makeHttpError(`Asset download returned HTTP ${response.status}`, response.status, retryAfterMs);
    }

    const actualMime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || mimeType || 'application/octet-stream';
    return { bytes: downloadedBytes, mimeType: actualMime };
  }

  async function extractSingleProjectIntel({
    project,
    domainsSet,
    maxPlansPerProject,
    maxDocsPerProject,
    activeCookie,
    floorPlanQualityIndex,
    classifiedReraIndex,
    onTokenUsage = () => {},
    onWarning = () => {},
  }) {
    const projectId = project.projectId || project.id;
    const { detail } = await fetchProjectDetailFull(projectId, activeCookie);
    const p = detail?.project || {};
    const projectName = p.marketing_name || p.project_name || project.projectName || project.name || projectId;
    const tier = String(p.tier || detail?.meta?.tier || project.tier || '').toLowerCase();

    let reraBundle = { files: [] };
    if (domainsSet.has('noc_legal') || domainsSet.has('site')) {
      try {
        reraBundle = await fetchGruhaProjectReraFiles(projectId, {
          origin,
          tier,
          fallbackName: projectName,
          cookie: activeCookie,
          fetchImpl,
        });
      } catch (err) {
        onWarning(`RERA file list failed for ${projectName}: ${err.message}`);
      }
    }

    const projectRows = [];

    // DOMAIN 1: Site Metrics & Master Plan (`site`)
    if (domainsSet.has('site')) {
      projectRows.push(...extractDeterministicSiteInsights({ projectId, projectName, tier, detail }));

      const masterAsset = findMasterPlanAsset({
        detail,
        reraFiles: reraBundle.files,
        classifiedReraIndex,
        rootOrigin: root.origin,
      });

      if (masterAsset) {
        try {
          const downloaded = await downloadProtectedAsset(
            {
              sourceUrl: masterAsset.sourceUrl,
              mimeType: masterAsset.mimeType,
              projectId,
              assetId: masterAsset.id,
              refreshType: 'project',
            },
            activeCookie,
          );

          let visionBytes = downloaded.bytes;
          let visionMime = downloaded.mimeType;
          if (downloaded.mimeType === 'application/pdf') {
            const inspected = extractPdfPagesForInspection(downloaded.bytes, { scanLimit: 3, maxRenderedPages: 1 });
            visionBytes = inspected.selectedPages[0]?.image?.bytes || null;
            visionMime = inspected.selectedPages[0]?.image?.mimeType || 'image/png';
          } else if (IMAGE_MIME_TYPES.has(downloaded.mimeType)) {
            const norm = normalizeImageForAnalysis(downloaded.bytes, downloaded.mimeType, { maxBytes: 4 * 1024 * 1024, maxDimension: 2000 });
            visionBytes = norm.bytes;
            visionMime = norm.mimeType;
          }

          if (visionBytes) {
            const aiRes = await callGeminiJson({
              systemInstruction: MASTER_PLAN_SYSTEM_PROMPT,
              parts: [
                `Project: ${projectName} (${p.total_units || '?'} units, ${p.total_towers || '?'} towers, ${p.open_space_pct || '?'}% open space). Asset: ${masterAsset.label}.`,
                { bytes: visionBytes, mimeType: visionMime },
              ],
            });
            onTokenUsage(aiRes.inputTokens, aiRes.outputTokens);

            const findings = Array.isArray(aiRes.data?.findings) ? aiRes.data.findings.slice(0, 2) : [];
            for (const f of findings) {
              const factKey = String(f.fact_key || 'site.master_plan_layout').trim();
              const factId = makeFactId(projectId, masterAsset.id, factKey);
              let savedProof = null;
              const parsedBbox = parseNormalizedBbox(f.bbox_norm);
              if (f.proof_worth_showing && parsedBbox) {
                const cropped = cropProofFromDocument({
                  bytes: downloaded.bytes,
                  mimeType: downloaded.mimeType,
                  pageNumber: 1,
                  bboxNorm: parsedBbox,
                  proofExcerpt: f.proof_excerpt || '',
                });
                if (cropped) {
                  savedProof = await saveProofCrop({ outputDir: reportsDir, projectId, factId, cropResult: cropped });
                }
              }

              projectRows.push(
                normalizeFactRow({
                  fact_id: factId,
                  project_id: projectId,
                  project_name: projectName,
                  tier,
                  entity_type: 'project',
                  entity_id: masterAsset.id,
                  entity_label: masterAsset.label,
                  agent_id: 'sharon',
                  domain: 'master_plan',
                  fact_key: factKey,
                  question_intents: f.question_intents || 'master plan|stp|transformer|entry|amenities|layout',
                  verdict: f.verdict,
                  severity: f.severity,
                  confidence: f.confidence ?? 0.84,
                  structured_json: f.structured_data || {},
                  hud_headline: f.hud_headline,
                  spoken_answer: f.spoken_answer,
                  buyer_verify_q: f.buyer_verify_q || '',
                  proof_worth_showing: Boolean(savedProof),
                  source_type: 'master_plan',
                  source_doc_id: masterAsset.id,
                  source_page: 1,
                  crop_bbox_norm: savedProof ? parsedBbox : '',
                  proof_excerpt: f.proof_excerpt || '',
                  proof_caption: savedProof ? f.proof_caption || `${projectName} Master Plan proof` : '',
                  proof_image_ref: savedProof?.relPath || '',
                }),
              );
            }
          }
        } catch (err) {
          onWarning(`Master plan vision skipped on ${projectName}: ${err.message}`);
        }
      }
    }

    // DOMAIN 2: Geo-Location 500m Spatial Hazard & Buffer Scan (`geo`)
    if (domainsSet.has('geo')) {
      try {
        const geoRows = await geoAnalyzer({
          project: { id: projectId, name: projectName, tier },
          projectDetail: p,
          outputDir: reportsDir,
          fetchImpl,
        });
        for (const r of geoRows) {
          projectRows.push(normalizeFactRow(r));
        }
      } catch (err) {
        onWarning(`Geo hazard scan failed on ${projectName}: ${err.message}`);
      }
    }

    // DOMAIN 3: Floor-Plan Vaastu & Room Usability (`floor_plan`)
    if (domainsSet.has('floor_plan') && maxPlansPerProject > 0) {
      const plans = selectFloorPlansForProject({
        detail,
        projectId,
        rootOrigin: root.origin,
        goodByProject: floorPlanQualityIndex.goodByProject,
        badImageIds: floorPlanQualityIndex.badImageIds,
        maxPlans: maxPlansPerProject,
      });

      for (const plan of plans) {
        try {
          const downloaded = await downloadProtectedAsset(
            {
              sourceUrl: plan.sourceUrl,
              mimeType: plan.mimeType,
              projectId,
              assetId: plan.imageId,
              refreshType: 'project',
            },
            activeCookie,
          );
          const normalizedImg = normalizeImageForAnalysis(downloaded.bytes, downloaded.mimeType, {
            maxBytes: 4 * 1024 * 1024,
            maxDimension: 2048,
          });

          const aiRes = await callGeminiJson({
            systemInstruction: FLOOR_PLAN_SYSTEM_PROMPT,
            parts: [
              `Project: ${projectName}\nUnit Plan Label: ${plan.label}\nKnown Unit Metadata: ${JSON.stringify(plan.unitMeta || {})}`,
              { bytes: normalizedImg.bytes, mimeType: normalizedImg.mimeType },
            ],
          });
          onTokenUsage(aiRes.inputTokens, aiRes.outputTokens);

          const findings = Array.isArray(aiRes.data?.findings) ? aiRes.data.findings.slice(0, 4) : [];
          for (const f of findings) {
            const factKey = String(f.fact_key || 'room.layout_check').trim();
            const entityId = plan.unitMeta?.unit_type_id || plan.imageId;
            const factId = makeFactId(projectId, entityId, factKey);
            const parsedBbox = parseNormalizedBbox(f.bbox_norm);
            let savedProof = null;

            if (f.proof_worth_showing && parsedBbox) {
              const cropped = cropProofFromDocument({
                bytes: downloaded.bytes,
                mimeType: downloaded.mimeType,
                pageNumber: 1,
                bboxNorm: parsedBbox,
              });
              if (cropped) {
                savedProof = await saveProofCrop({ outputDir: reportsDir, projectId, factId, cropResult: cropped });
              }
            }

            projectRows.push(
              normalizeFactRow({
                fact_id: factId,
                project_id: projectId,
                project_name: projectName,
                tier,
                entity_type: 'unit_plan',
                entity_id: entityId,
                entity_label: plan.label,
                agent_id: 'ananya',
                domain: f.domain === 'vaastu' ? 'vaastu' : 'room_usability',
                fact_key: factKey,
                question_intents: f.question_intents || 'vaastu|washroom|kitchen|bedroom size|room dimensions|balcony|floor plan',
                verdict: f.verdict,
                severity: f.severity,
                confidence: f.confidence ?? 0.85,
                structured_json: {
                  compass_present: aiRes.data?.compass_present ?? null,
                  north_points_to: aiRes.data?.north_points_to ?? null,
                  ...(f.structured_data || {}),
                },
                hud_headline: f.hud_headline,
                spoken_answer: f.spoken_answer,
                buyer_verify_q: f.buyer_verify_q || '',
                proof_worth_showing: Boolean(savedProof),
                source_type: 'floor_plan',
                source_doc_id: plan.imageId,
                source_page: 1,
                crop_bbox_norm: savedProof ? parsedBbox : '',
                proof_excerpt: f.proof_excerpt || '',
                proof_caption: savedProof ? f.proof_caption || `${plan.label} — cropped floor plan proof` : '',
                proof_image_ref: savedProof?.relPath || '',
              }),
            );
          }

          if (requestDelayMs > 0) await new Promise((r) => setTimeout(r, requestDelayMs));
        } catch (err) {
          onWarning(`Floor plan inspection failed (${projectName} / ${plan.label}): ${err.message}`);
        }
      }
    }

    // DOMAIN 4: Deep RERA NOCs, Approvals, Land Title & ATS Clauses (`noc_legal`)
    if (domainsSet.has('noc_legal')) {
      const { selected, presentDocTypes } = selectReraDocumentsForDeepInspection({
        reraFiles: reraBundle.files,
        classifiedReraIndex,
        maxDocs: maxDocsPerProject,
      });

      projectRows.push(
        ...buildMissingCriticalNocRows({
          projectId,
          projectName,
          tier,
          presentDocTypes,
          reraFiles: reraBundle.files,
        }),
      );

      for (const doc of selected) {
        try {
          const downloaded = await downloadProtectedAsset(
            {
              sourceUrl: doc.sourceUrl,
              mimeType: doc.contentType,
              projectId,
              assetId: doc.documentId,
              refreshType: 'rera',
            },
            activeCookie,
          );

          const promptParts = [];
          let totalPages = 1;

          if (downloaded.mimeType === 'application/pdf') {
            const inspected = extractPdfPagesForInspection(downloaded.bytes, {
              scanLimit: 24,
              maxRenderedPages: 3,
              priorityKeywords: doc.keywords || [],
            });
            if (inspected.encrypted || inspected.pageCount === 0) continue;
            totalPages = inspected.pageCount;

            const textDigest = inspected.pages
              .filter((pg) => pg.text.length > 0)
              .slice(0, 12)
              .map((pg) => `[Page ${pg.pageNumber} Text]: ${pg.text.slice(0, 1600)}`)
              .join('\n\n');

            promptParts.push(
              `Project: ${projectName} (Units: ${p.total_units || '?'}, Towers: ${p.total_towers || '?'}, Max Floors: ${p.total_floors_max || '?'}, Committed Possession: ${p.possession_date_committed || p.expected_possession_date || '?'})\nDocument Label: ${doc.cleanLabel}\nClassified Type: ${doc.documentType} (${doc.categoryGroup})\nTotal PDF Pages: ${totalPages}\nDefault Specialist: ${doc.defaultAgentId}\n\nExtracted Document Text:\n${textDigest || '(Scanned image PDF — read from attached page images)'}`,
            );

            for (const selPage of inspected.selectedPages) {
              if (selPage.image?.bytes) {
                promptParts.push(`Attached Visual Image for page_number=${selPage.pageNumber}:`);
                promptParts.push({ bytes: selPage.image.bytes, mimeType: selPage.image.mimeType });
              }
            }
          } else if (IMAGE_MIME_TYPES.has(downloaded.mimeType)) {
            const norm = normalizeImageForAnalysis(downloaded.bytes, downloaded.mimeType, {
              maxBytes: 4 * 1024 * 1024,
              maxDimension: 2048,
            });
            promptParts.push(
              `Project: ${projectName} (Units: ${p.total_units || '?'}, Max Floors: ${p.total_floors_max || '?'})\nDocument Label: ${doc.cleanLabel}\nClassified Type: ${doc.documentType}\nAttached Visual Image for page_number=1:`,
            );
            promptParts.push({ bytes: norm.bytes, mimeType: norm.mimeType });
          } else {
            continue;
          }

          const aiRes = await callGeminiJson({
            systemInstruction: RERA_DOC_SYSTEM_PROMPT,
            parts: promptParts,
          });
          onTokenUsage(aiRes.inputTokens, aiRes.outputTokens);

          const findings = Array.isArray(aiRes.data?.findings) ? aiRes.data.findings.slice(0, 2) : [];
          for (const f of findings) {
            const factKey = String(f.fact_key || `noc.${doc.documentType.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`).trim();
            const factId = makeFactId(projectId, doc.documentId, factKey);
            const sourcePage = Math.max(1, Math.min(totalPages, Math.round(Number(f.source_page) || 1)));
            const parsedBbox = parseNormalizedBbox(f.bbox_norm);
            let savedProof = null;
            let resolvedBbox = parsedBbox;

            if (f.proof_worth_showing && (parsedBbox || (f.proof_excerpt && String(f.proof_excerpt).length >= 10))) {
              const cropped = cropProofFromDocument({
                bytes: downloaded.bytes,
                mimeType: downloaded.mimeType,
                pageNumber: sourcePage,
                bboxNorm: parsedBbox,
                proofExcerpt: f.proof_excerpt || '',
              });
              if (cropped) {
                resolvedBbox = cropped.bboxNorm || parsedBbox;
                savedProof = await saveProofCrop({ outputDir: reportsDir, projectId, factId, cropResult: cropped });
              }
            }

            projectRows.push(
              normalizeFactRow({
                fact_id: factId,
                project_id: projectId,
                project_name: projectName,
                tier,
                entity_type: 'document',
                entity_id: doc.documentId,
                entity_label: doc.cleanLabel,
                agent_id: f.agent_id || doc.defaultAgentId,
                domain: f.domain || doc.defaultDomain,
                fact_key: factKey,
                question_intents: f.question_intents || `${doc.documentType.toLowerCase()}|noc|approval|rera|legal`,
                verdict: f.verdict,
                severity: f.severity,
                confidence: f.confidence ?? 0.88,
                structured_json: {
                  document_type: doc.documentType,
                  total_pages: totalPages,
                  ...(f.structured_data || {}),
                },
                hud_headline: f.hud_headline,
                spoken_answer: f.spoken_answer,
                buyer_verify_q: f.buyer_verify_q || '',
                proof_worth_showing: Boolean(savedProof),
                source_type: 'rera_pdf',
                source_doc_id: doc.documentId,
                source_page: sourcePage,
                crop_bbox_norm: savedProof ? resolvedBbox : '',
                proof_excerpt: f.proof_excerpt || '',
                proof_caption: savedProof
                  ? f.proof_caption || `${doc.cleanLabel} (Page ${sourcePage})`
                  : '',
                proof_image_ref: savedProof?.relPath || '',
              }),
            );
          }

          if (requestDelayMs > 0) await new Promise((r) => setTimeout(r, requestDelayMs));
        } catch (err) {
          onWarning(`RERA doc inspection failed (${projectName} / ${doc.cleanLabel}): ${err.message}`);
        }
      }
    }

    return projectRows;
  }

  function computeJobStats(rows) {
    const stats = {
      totalFacts: rows.length,
      riskCount: 0,
      watchCount: 0,
      goodCount: 0,
      infoCount: 0,
      missingCount: 0,
      proofCropsCount: 0,
      byAgent: {},
      byDomain: {},
    };
    for (const r of rows) {
      if (r.verdict === 'RISK') stats.riskCount++;
      else if (r.verdict === 'WATCH') stats.watchCount++;
      else if (r.verdict === 'GOOD') stats.goodCount++;
      else if (r.verdict === 'MISSING') stats.missingCount++;
      else stats.infoCount++;
      if (r.proof_image_ref) stats.proofCropsCount++;
      stats.byAgent[r.agent_id] = (stats.byAgent[r.agent_id] || 0) + 1;
      stats.byDomain[r.domain] = (stats.byDomain[r.domain] || 0) + 1;
    }
    return stats;
  }

  function snapshot(job, since) {
    const decorated = (since !== undefined ? job.results.slice(since) : job.results).map(decorateRowWithProofUrl);
    return {
      id: job.id,
      status: job.status,
      tiers: job.tiers,
      domains: job.domains,
      totalProjects: job.totalProjects,
      projectsCompleted: job.projectsCompleted,
      projectsResumed: job.projectsResumed,
      currentProjectName: job.currentProjectName,
      totalInputTokens: job.totalInputTokens,
      totalOutputTokens: job.totalOutputTokens,
      stats: computeJobStats(job.results),
      csvPath: job.csvFileName,
      summaryCsvPath: job.summaryCsvFileName,
      resumedFromCsv: job.resumedFromCsv,
      results: decorated,
      error: job.error,
      warnings: [...job.warnings],
    };
  }

  async function runJob(job) {
    try {
      await mkdir(reportsDir, { recursive: true });
      const checkpoint = job.resumedFromCsv ? await loadCompletedIntelFromCsv(job.csvFullPath) : null;

      if (checkpoint?.exists) {
        job.results.push(...checkpoint.existingRows);
        job.projectsResumed = checkpoint.completedProjectIds.size;
        if (!checkpoint.endsWithNewline) {
          await appendFile(job.csvFullPath, '\r\n', 'utf8');
        }
        log(`Resuming ${job.csvFileName} (${checkpoint.existingRows.length} facts across ${checkpoint.completedProjectIds.size} projects)`);
      } else {
        await writeFile(job.csvFullPath, `${INTEL_CSV_HEADERS.join(',')}\r\n`, 'utf8');
      }

      const [floorPlanQualityIndex, classifiedReraIndex] = await Promise.all([
        loadFloorPlanQualityIndex(reportsDir),
        loadClassifiedReraIndex(reportsDir),
      ]);

      const activeCookie = resolveLiveCookie(cookie);
      let projectList;
      if (Array.isArray(job.projectIds) && job.projectIds.length > 0) {
        projectList = job.projectIds.map((id) =>
          typeof id === 'string' ? { projectId: id.trim(), projectName: id.trim(), tier: '' } : id,
        );
      } else if (job.projectsFile) {
        const allFromFile = await loadProjectListFromFile(job.projectsFile);
        projectList = allFromFile.slice(job.offset, job.maxProjects ? job.offset + job.maxProjects : undefined);
      } else {
        const listing = await fetchGruhaProjects({
          origin,
          tiers: job.tiers,
          maxNeeded: job.maxProjects ? job.offset + job.maxProjects : Infinity,
          requestDelayMs,
          cookie: activeCookie,
          fetchImpl,
        });
        projectList = listing.projects.slice(job.offset, job.maxProjects ? job.offset + job.maxProjects : undefined);
      }

      if (!projectList) projectList = [];
      job.totalProjects = projectList.length;
      const domainsSet = new Set(job.domains);
      const completedSet = checkpoint?.completedProjectIds ?? new Set();
      const seenFacts = new Set(checkpoint?.completedFactIds ?? []);

      for (const project of projectList) {
        if (job.cancelled) {
          job.status = 'cancelled';
          job.finishedAt = Date.now();
          await writeFile(job.summaryCsvFullPath, formatIntelSummaryCsv(job.results), 'utf8');
          return;
        }

        const pid = project.projectId || project.id;
        if (completedSet.has(pid)) {
          job.projectsCompleted++;
          continue;
        }

        job.currentProjectName = project.projectName || pid;
        log(`[${job.projectsCompleted + 1}/${job.totalProjects}] Extracting multi-agent intelligence for ${job.currentProjectName}...`);

        const failureRows = [];
        const newRows = await extractSingleProjectIntel({
          project,
          domainsSet,
          maxPlansPerProject: job.maxPlansPerProject,
          maxDocsPerProject: job.maxDocsPerProject,
          activeCookie,
          floorPlanQualityIndex,
          classifiedReraIndex,
          onWarning: (message) => {
            job.warnings.push(message);
            logError(message);
            const category = message.startsWith('Geo') ? 'geo' : message.startsWith('Floor plan') ? 'floor_plan' : message.startsWith('Master plan') ? 'site' : 'noc_legal';
            failureRows.push(normalizeFactRow({
              project_id: pid, project_name: job.currentProjectName, tier: project.tier,
              entity_type: 'extraction', entity_id: makeFactId(pid, 'extraction', message.split(':')[0]),
              agent_id: category === 'geo' ? 'karthik' : category === 'floor_plan' ? 'ananya' : category === 'site' ? 'sharon' : 'sana',
              domain: category, fact_key: `extraction.${category}_unavailable`, verdict: 'MISSING',
              hud_headline: `${category.replaceAll('_', ' ')} check incomplete`,
              spoken_answer: message, buyer_verify_q: 'Retry this project in a new report when the source is available.',
            }));
          },
          onTokenUsage: (tokens, outputTokens) => {
            job.totalInputTokens += Number(tokens) || 0;
            job.totalOutputTokens += Number(outputTokens) || 0;
          },
        });
        newRows.push(...failureRows);

        const uniqueRows = [];
        for (const r of newRows) {
          if (seenFacts.has(r.fact_id)) continue;
          seenFacts.add(r.fact_id);
          uniqueRows.push(r);
          job.results.push(r);
        }

        if (uniqueRows.length > 0) {
          const chunk = `${uniqueRows.map(formatIntelCsvRow).join('\r\n')}\r\n`;
          await appendFile(job.csvFullPath, chunk, 'utf8');
        }
        await writeFile(job.summaryCsvFullPath, formatIntelSummaryCsv(job.results), 'utf8');

        job.projectsCompleted++;
        log(
          `    -> ${uniqueRows.length} insights (${uniqueRows.filter((r) => r.proof_image_ref).length} cropped proofs) saved for ${job.currentProjectName}`,
        );
      }

      await writeFile(job.summaryCsvFullPath, formatIntelSummaryCsv(job.results), 'utf8');
      job.currentProjectName = null;
      job.status = job.cancelled ? 'cancelled' : 'completed';
      job.finishedAt = Date.now();
      log(`Completed ${job.csvFileName}: ${job.results.length} total insights across ${job.projectsCompleted} projects.`);
    } catch (err) {
      job.status = 'failed';
      job.error = err?.message || String(err);
      job.finishedAt = Date.now();
      logError(`Job ${job.id} failed: ${job.error}`);
    }
  }

  return {
    reportsDir,
    listReports() {
      return listIntelReportCsvs(reportsDir);
    },

    start({
      tiers = POLYGON_TIERS,
      domains = INTEL_DOMAINS,
      maxProjects = 5,
      offset = 0,
      maxPlansPerProject = 3,
      maxDocsPerProject = 8,
      resumeCsv = null,
      projectIds = null,
      projectsFile = null,
    } = {}) {
      prune();
      const id = randomUUID();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

      let csvFileName = `agent-intelligence-${stamp}-${id.slice(0, 8)}.csv`;
      let resumeFullPath = null;
      let resumedFromCsv = null;
      if (resumeCsv) {
        const baseName = path.basename(String(resumeCsv));
        if (baseName.endsWith('.csv') && existsSync(path.join(reportsDir, baseName))) {
          csvFileName = baseName;
          resumedFromCsv = baseName;
        } else if (existsSync(path.resolve(String(resumeCsv)))) {
          const abs = path.resolve(String(resumeCsv));
          csvFileName = path.basename(abs);
          resumedFromCsv = csvFileName;
          resumeFullPath = abs;
        }
      }

      const summaryCsvFileName = csvFileName.startsWith('agent-intelligence-')
        ? csvFileName.replace(/^agent-intelligence-/, 'agent-intelligence-summary-')
        : `agent-intelligence-summary-${csvFileName}`;
      const validDomains = (Array.isArray(domains) ? domains : INTEL_DOMAINS).filter((d) => INTEL_DOMAINS.includes(d));

      const job = {
        id,
        status: 'running',
        cancelled: false,
        tiers: Array.isArray(tiers) && tiers.length > 0 ? tiers : POLYGON_TIERS,
        domains: validDomains.length > 0 ? validDomains : INTEL_DOMAINS,
        maxProjects: maxProjects ? Math.max(1, Number(maxProjects)) : undefined,
        offset: Math.max(0, Number(offset) || 0),
        maxPlansPerProject: Math.max(0, Math.min(10, Number(maxPlansPerProject ?? 3))),
        maxDocsPerProject: Math.max(0, Math.min(25, Number(maxDocsPerProject ?? 8))),
        projectIds,
        projectsFile,
        totalProjects: 0,
        projectsCompleted: 0,
        projectsResumed: 0,
        currentProjectName: null,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        csvFileName,
        csvFullPath: resumeFullPath ?? path.join(reportsDir, csvFileName),
        summaryCsvFileName,
        summaryCsvFullPath: path.join(reportsDir, summaryCsvFileName),
        resumedFromCsv,
        results: [],
        error: null,
        warnings: [],
        finishedAt: null,
      };

      jobs.set(id, job);
      job.done = runJob(job);
      return snapshot(job);
    },

    get(id, since) {
      prune();
      const job = jobs.get(id);
      return job ? snapshot(job, since) : null;
    },

    cancel(id) {
      const job = jobs.get(id);
      if (!job) return null;
      if (job.status === 'running') {
        job.cancelled = true;
      }
      return snapshot(job);
    },

    getCsv(id, { summary = false } = {}) {
      const job = jobs.get(id);
      if (!job) return null;
      return {
        fileName: summary ? job.summaryCsvFileName : job.csvFileName,
        csv: summary ? formatIntelSummaryCsv(job.results) : formatIntelCsv(job.results),
      };
    },

    getProofFilePath(projectId, fileName) {
      if ([projectId, fileName].some((v) => String(v).includes(".."))) return null;
      if (!/^[a-zA-Z0-9._-]+$/.test(String(projectId || '')) || !/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg)$/i.test(String(fileName || ''))) {
        return null;
      }
      const resolved = path.resolve(reportsDir, 'proof-crops', projectId, fileName);
      const allowedRoot = path.resolve(reportsDir, 'proof-crops');
      if (!resolved.startsWith(allowedRoot + path.sep)) return null;
      return existsSync(resolved) ? resolved : null;
    },

    waitFor(id) {
      const job = jobs.get(id);
      return job?.done ?? Promise.resolve();
    },
  };
}
