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
  analyzeProjectImage,
  classifyReraDocument,
  MODEL as DECISIONS_MODEL,
} from './decisions.js';
import {
  BROKEN_FILE_LABEL,
  fetchGruhaProjectReraFiles,
} from './gruha-rera-analyzer.js';
import { normalizeImageForAnalysis } from './image-resize.js';
import { renderPdfFirstPageFromBuffer } from './pdf-pages.js';
import {
  cropProofFromDocument,
  extractPdfPagesForInspection,
  formatNormalizedBbox,
  openPdfForDeepInspection,
  parseNormalizedBbox,
  planPdfPageBatches,
  saveProofCrop,
} from './proof-cropper.js';
import {
  fetchS3Object,
  getS3ConfigFromEnv,
  loadDbExportDocumentsByProject,
} from './s3-client.js';

const JOB_TTL_MS = 45 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024;
const MAX_S3_DOWNLOAD_BYTES = 80 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export const DEFAULT_INTEL_MODEL = process.env.GEMINI_INTEL_MODEL || 'gemini-4-carbon';
export const FALLBACK_INTEL_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_OPENAI_INTEL_MODEL = process.env.OPENAI_INTEL_MODEL || 'gpt-6.2-astra';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_DEEPSEEK_INTEL_MODEL = process.env.DEEPSEEK_INTEL_MODEL || 'deepseek-flash';
export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

export const INTEL_PROVIDERS = ['deepseek', 'openai', 'gemini', 'gemini_decisions'];
export const INTEL_MODES = ['standard', 'deep', 'plans_only'];
export const INTEL_SOURCES = ['api', 'db_s3'];

export function isFatalBillingOrAuthError(err) {
  if (!err) return false;
  if (extractErrorDetails(err).isFatalBillingOrAuth) return true;
  const msg = String(err?.message || err || '');
  return /prepayment credits are depleted|"code"\s*:\s*(?:401|402)\b|"status"\s*:\s*"UNAUTHENTICATED"|API key not valid|API_KEY_INVALID|invalid_api_key|insufficient_quota|insufficient balance|authentication fails|Incorrect API key provided|exceeded your current quota/i.test(msg);
}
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
  'token_model',
  'token_role',
  'row_input_tokens',
  'row_output_tokens',
  'row_thinking_tokens',
  'row_total_tokens',
  'call_batch_rows',
  'call_total_tokens',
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
  'reasoning_input_tokens',
  'reasoning_output_tokens',
  'reasoning_thinking_tokens',
  'reasoning_total_tokens',
  'decisions_total_tokens',
  'combined_total_tokens',
  'reasoning_models',
];

const RERA_DOC_PRIORITY = new Map([
  // Tier 1: Critical NOCs & Affidavits-in-lieu
  ['Electricity NOC (BESCOM)', { priority: 100, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['bescom', 'kva', 'kv', 'substation', 'transformer', 'tariff', 'temporary', 'affidavit'] }],
  ['Water & Sewage NOC (BWSSB)', { priority: 99, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['bwssb', 'water', 'borewell', 'stp', 'sewage', 'kld', 'tanker', 'municipal'] }],
  ['Groundwater NOC (KGWA)', { priority: 94, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['kgwa', 'groundwater', 'borewell', 'recharge', 'yield', 'valid'] }],
  ['Fire Safety NOC', { priority: 97, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['fire', 'height', 'meters', 'floors', 'setback', 'valid'] }],
  ['Airport Height NOC (AAI / HAL)', { priority: 96, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['aai', 'hal', 'height', 'amsl', 'elevation', 'valid', 'expiry'] }],
  ['Environmental Clearance', { priority: 95, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['seiaa', 'ec', 'built-up', 'stp', 'cer', 'greenbelt', 'valid'] }],
  ['Pollution Control NOC (KSPCB)', { priority: 93, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['kspcb', 'consent', 'cfe', 'dg', 'stp', 'discharge', 'valid'] }],
  ['Affidavit / Undertaking', { priority: 92, agentId: 'sana', domain: 'noc_clearance', profile: 'legal', keywords: ['affidavit', 'undertaking', 'noc', 'bescom', 'bwssb', 'pending', 'applied'] }],
  ['Form B Affidavit', { priority: 90, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['encumbrance', 'title', 'mortgage', 'completion', 'owner', 'litigation'] }],
  ['JDA Affidavit / Undertaking', { priority: 89, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['joint', 'share', 'owner', 'developer', 'allocation'] }],
  ['Section 3 Affidavit', { priority: 87, agentId: 'sana', domain: 'noc_clearance', profile: 'legal', keywords: ['ongoing', 'booking', 'marketing', 'prior'] }],
  // Tier 2: RERA Orders, Core Approvals & Land Title
  ['RERA Reply / Order', { priority: 86, agentId: 'sana', domain: 'approvals_permits', profile: 'approval', keywords: ['query', 'extension', 'penalty', 'notice', 'order', 'delay', 'corrigendum'] }],
  ['Plan Sanction Order', { priority: 85, agentId: 'sana', domain: 'approvals_permits', profile: 'approval', keywords: ['sanction', 'far', 'fsi', 'floors', 'units', 'road width', 'relinquishment'] }],
  ['Occupancy Certificate (OC)', { priority: 84, agentId: 'sana', domain: 'approvals_permits', profile: 'approval', keywords: ['occupancy', 'completion', 'partial', 'blocks', 'towers'] }],
  ['Commencement Certificate (CC)', { priority: 82, agentId: 'sana', domain: 'approvals_permits', profile: 'approval', keywords: ['commencement', 'plinth', 'foundation', 'sanction'] }],
  ['Building License', { priority: 81, agentId: 'sana', domain: 'approvals_permits', profile: 'approval', keywords: ['license', 'validity', 'floors', 'dwelling', 'condition'] }],
  ['Title Report / Legal Opinion', { priority: 80, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['title', 'litigation', 'mortgage', 'charge', 'encumbrance', 'survey', 'khata'] }],
  ['Joint Development / Sharing Agreement (JDA)', { priority: 79, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['ratio', 'share', 'revenue', 'area', 'landowner', 'mortgage', 'deposit'] }],
  ['Encumbrance Certificate (EC)', { priority: 78, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['form 15', 'form 16', 'nil', 'mortgage', 'bank', 'loan', 'charge'] }],
  ['Relinquishment / Gift / Partition Deed', { priority: 75, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['park', 'civic amenity', 'road widening', 'area', 'sqm'] }],
  ['Sale Deed', { priority: 73, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['vendor', 'purchaser', 'schedule', 'survey', 'consideration'] }],
  ['Land Conversion Order', { priority: 71, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['non-agricultural', 'residential', 'dc', 'condition', 'kharaab'] }],
  ['RERA Certificate', { priority: 70, agentId: 'sana', domain: 'approvals_permits', profile: 'approval', keywords: ['registration', 'valid', 'completion', 'approved'] }],
  // Tier 3: Buyer Agreements & Financial Clauses
  ['Agreement for Sale (ATS)', { priority: 88, agentId: 'simran', domain: 'finance_ats', profile: 'ats', keywords: ['possession', 'grace', 'force majeure', 'interest', 'forfeiture', 'cancellation', 'corpus', 'maintenance', 'escalation'] }],
  ['Allotment Letter', { priority: 74, agentId: 'simran', domain: 'finance_ats', profile: 'ats', keywords: ['booking', 'cancellation', 'forfeiture', 'payment', 'gst', 'possession'] }],
  ['Project Cost / Funding Estimate', { priority: 66, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['estimated cost', 'incurred', 'balance', 'form 1', 'form 2', 'form 3'] }],
]);

// Extended metadata for deep single-project extraction covering all RERA document types.
const DEEP_RERA_DOC_META = new Map([
  ...RERA_DOC_PRIORITY.entries(),
  ['Work Order (BDA / BBMP)', { priority: 83, agentId: 'sana', domain: 'approvals_permits', profile: 'approval', keywords: ['work order', 'road', 'civic', 'bank guarantee', 'condition', 'validity'] }],
  ['Telecom NOC (BSNL)', { priority: 69, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['bsnl', 'telecom', 'duct', 'valid', 'condition'] }],
  ['Tree / Forest NOC', { priority: 69, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['tree', 'forest', 'buffer', 'compensatory'] }],
  ['Metro / Railway / Lift / Traffic NOC', { priority: 69, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['bmrcl', 'metro', 'railway', 'lift', 'traffic', 'valid'] }],
  ['Other NOC / Clearance', { priority: 68, agentId: 'sana', domain: 'noc_clearance', profile: 'noc', keywords: ['noc', 'clearance', 'condition', 'valid'] }],
  ['Khata / Khata Extract', { priority: 72, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['khata', 'pid', 'owner', 'area', 'tax'] }],
  ['Mutation Register (MR)', { priority: 67, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['mutation', 'survey', 'owner', 'extent'] }],
  ['Land Survey / Revenue Record (Akarband / Phodi / RTC)', { priority: 67, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['rtc', 'pahani', 'survey', 'akarband', 'kharab', 'extent'] }],
  ['Power of Attorney (GPA)', { priority: 76, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['attorney', 'gpa', 'sell', 'conveyance', 'mortgage', 'irrevocable', 'revoke'] }],
  ['Family Tree / Death Certificate', { priority: 62, agentId: 'sana', domain: 'land_title', profile: 'legal', keywords: ['heir', 'family', 'death', 'deceased'] }],
  ['Master Plan', { priority: 77, agentId: 'sharon', domain: 'master_plan', profile: 'drawing', isDrawing: true, keywords: ['stp', 'owc', 'transformer', 'entry', 'exit', 'setback', 'park', 'road', 'legend'] }],
  ['Floor Plan', { priority: 76, agentId: 'ananya', domain: 'tower_floor_plate', profile: 'drawing', isDrawing: true, keywords: ['parking', 'basement', 'lift', 'stair', 'refuge', 'corridor', 'units', 'setback'] }],
  ['Individual Floor Plan', { priority: 76, agentId: 'ananya', domain: 'room_usability', profile: 'drawing', isDrawing: true, keywords: ['bedroom', 'kitchen', 'toilet', 'balcony', 'north', 'carpet'] }],
  ['STP Drawing / Report', { priority: 75, agentId: 'sana', domain: 'engineering_safety', profile: 'drawing', isDrawing: true, keywords: ['kld', 'stp', 'mbbr', 'sbr', 'mbr', 'reuse', 'sludge'] }],
  ['Elevation Drawing', { priority: 72, agentId: 'sharon', domain: 'elevation_structure', profile: 'drawing', isDrawing: true, keywords: ['height', 'section', 'floor', 'terrace', 'basement', 'elevation'] }],
  ['CDP Map', { priority: 74, agentId: 'karthik', domain: 'connectivity_zoning', profile: 'drawing', isDrawing: true, keywords: ['zoning', 'residential', 'buffer', 'lake', 'rajakaluve', 'road', 'widening'] }],
  ['Village Map / ADLR / Survey Sketch', { priority: 68, agentId: 'karthik', domain: 'connectivity_zoning', profile: 'drawing', isDrawing: true, keywords: ['survey', 'nala', 'lake', 'kharab', 'boundary', 'road', 'map'] }],
  ['Structural Stability / Engineer Certificate', { priority: 71, agentId: 'sana', domain: 'engineering_safety', profile: 'specs', keywords: ['structural', 'seismic', 'wind', 'engineer', 'license', 'validity', 'safety'] }],
  ['Technical / Project Specifications', { priority: 73, agentId: 'riya', domain: 'project_specs', profile: 'specs', keywords: ['structure', 'mivan', 'flooring', 'electrical', 'lift', 'plumbing', 'fire', 'dg', 'ev'] }],
  ['Unit Break-up / Area Statement', { priority: 72, agentId: 'riya', domain: 'buyer_advisory', profile: 'specs', keywords: ['bhk', 'carpet', 'built-up', 'units', 'floor', 'area'] }],
  ['Amenities & Common Area Details', { priority: 73, agentId: 'sharon', domain: 'amenities_common', profile: 'specs', keywords: ['clubhouse', 'pool', 'gym', 'play', 'parking', 'common', 'sqft', 'sqm'] }],
  ['Project Brochure', { priority: 70, agentId: 'riya', domain: 'project_specs', profile: 'specs', keywords: ['amenity', 'specification', 'distance', 'tower', 'possession', 'brand'] }],
  ['Balance Sheet', { priority: 58, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['borrowings', 'equity', 'reserves', 'inventory', 'liabilities', 'assets', 'debt'] }],
  ['Profit & Loss Statement', { priority: 57, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['revenue', 'profit', 'loss', 'finance cost', 'tax', 'turnover'] }],
  ['Cash Flow Statement', { priority: 56, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['operating', 'investing', 'financing', 'cash', 'equivalent'] }],
  ['Auditor Report', { priority: 60, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['qualified', 'emphasis', 'going concern', 'contingent', 'litigation', 'default', 'loan'] }],
  ['Director Report', { priority: 50, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['director', 'risk', 'litigation', 'dividend', 'subsidiary'] }],
  ['Financial Statement', { priority: 56, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['borrowings', 'profit', 'loss', 'assets', 'liabilities'] }],
  ['Income Tax Return (ITR)', { priority: 48, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['assessment year', 'total income', 'tax', 'acknowledgement'] }],
  ['Payment / Fee Receipt', { priority: 46, agentId: 'simran', domain: 'promoter_financials', profile: 'financial', keywords: ['amount', 'paid', 'challan', 'receipt', 'bbmp', 'bescom', 'bwssb'] }],
  ['Property Tax Receipt', { priority: 46, agentId: 'sana', domain: 'land_title', profile: 'financial', keywords: ['tax', 'pid', 'khata', 'paid', 'year'] }],
  ['Water Tax / Bill', { priority: 45, agentId: 'sana', domain: 'noc_clearance', profile: 'financial', keywords: ['water', 'bill', 'meter', 'bwssb', 'paid'] }],
  ['Other Document', { priority: 52, agentId: 'riya', domain: 'buyer_advisory', profile: 'generic', keywords: [] }],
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

const DEEP_SKIP_RERA_DOC_TYPES = new Set([
  'Not Applicable / Not Available',
  BROKEN_FILE_LABEL,
]);

const PLAN_ONLY_DOC_TYPES = new Set([
  'Master Plan',
  'Floor Plan',
  'Individual Floor Plan',
]);

const DRAWING_DOC_TYPES = new Set([
  'Master Plan',
  'Floor Plan',
  'Individual Floor Plan',
  'STP Drawing / Report',
  'Elevation Drawing',
  'CDP Map',
  'Village Map / ADLR / Survey Sketch',
]);

export function normalizeFactKey(raw) {
  return String(raw ?? 'general.insight')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'general.insight';
}

function allocateFactId({ projectId, entityId, factKey, sourcePage = null, usedFactIds = null, deep = false }) {
  const normKey = normalizeFactKey(factKey);
  if (!deep) {
    return makeFactId(projectId, entityId, normKey);
  }
  const pageScope = sourcePage ? `${entityId}::p${sourcePage}` : entityId;
  let candidate = makeFactId(projectId, pageScope, normKey);
  if (!usedFactIds || !usedFactIds.has(candidate)) {
    usedFactIds?.add(candidate);
    return candidate;
  }
  let seq = 2;
  while (usedFactIds.has(candidate)) {
    candidate = makeFactId(projectId, pageScope, `${normKey}#${seq}`);
    seq++;
  }
  usedFactIds.add(candidate);
  return candidate;
}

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
  const factKey = normalizeFactKey(raw.fact_key ?? raw.factKey ?? 'general.insight');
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
    token_model: String(raw.token_model ?? raw.tokenModel ?? '').trim(),
    token_role: (() => {
      const r = String(raw.token_role ?? raw.tokenRole ?? 'none').trim().toLowerCase();
      return r === 'reasoning' || r === 'decisions' ? r : 'none';
    })(),
    row_input_tokens: Math.max(0, Math.round(Number(raw.row_input_tokens ?? raw.rowInputTokens) || 0)),
    row_output_tokens: Math.max(0, Math.round(Number(raw.row_output_tokens ?? raw.rowOutputTokens) || 0)),
    row_thinking_tokens: Math.max(0, Math.round(Number(raw.row_thinking_tokens ?? raw.rowThinkingTokens) || 0)),
    row_total_tokens: Math.max(0, Math.round(Number(raw.row_total_tokens ?? raw.rowTotalTokens) || 0)),
    call_batch_rows: Math.max(0, Math.round(Number(raw.call_batch_rows ?? raw.callBatchRows) || 0)),
    call_total_tokens: Math.max(0, Math.round(Number(raw.call_total_tokens ?? raw.callTotalTokens) || 0)),
  };
}

function splitIntExact(total, count) {
  const clean = Math.max(0, Math.round(Number(total) || 0));
  if (count <= 0) return [];
  const base = Math.floor(clean / count);
  const rem = clean % count;
  return Array.from({ length: count }, (_, i) => base + (i < rem ? 1 : 0));
}

function allocateTokenMetaToRows(rows, tokenMeta, fallbackModel = '') {
  if (!tokenMeta || !Array.isArray(rows) || rows.length === 0) return rows;
  const count = rows.length;
  const role = tokenMeta.role === 'decisions' ? 'decisions' : 'reasoning';
  const modelName = String(tokenMeta.model || (role === 'reasoning' ? fallbackModel : 'gemini-decision-1') || 'unknown').trim();
  const callInput = Math.max(0, Math.round(Number(tokenMeta.inputTokens) || 0));
  const callOutput = Math.max(0, Math.round(Number(tokenMeta.outputTokens) || 0));
  const callThinking = Math.max(0, Math.round(Number(tokenMeta.reasoningTokens) || 0));
  const explicitTotal = Number(tokenMeta.totalTokens);
  const hasSeparateThinking = role === 'reasoning' && /^gemini/i.test(modelName);
  const callTotal = Number.isFinite(explicitTotal) && explicitTotal > 0
    ? Math.round(explicitTotal)
    : callInput + callOutput + (hasSeparateThinking ? callThinking : 0);

  const inShares = splitIntExact(callInput, count);
  const outShares = splitIntExact(callOutput, count);
  const thkShares = splitIntExact(callThinking, count);
  const totShares = splitIntExact(callTotal, count);

  return rows.map((row, idx) => ({
    ...row,
    token_model: modelName,
    token_role: role,
    row_input_tokens: inShares[idx],
    row_output_tokens: outShares[idx],
    row_thinking_tokens: thkShares[idx],
    row_total_tokens: totShares[idx],
    call_batch_rows: count,
    call_total_tokens: callTotal,
  }));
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

export function buildProjectIntelSummaries(rows = [], { decisionsByProject = null } = {}) {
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
        reasoning_input_tokens: 0,
        reasoning_output_tokens: 0,
        reasoning_thinking_tokens: 0,
        reasoning_total_tokens: 0,
        decisions_total_tokens: 0,
        combined_total_tokens: 0,
        reasoningModels: new Set(),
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
    if (row.token_role === 'reasoning') {
      entry.reasoning_input_tokens += row.row_input_tokens;
      entry.reasoning_output_tokens += row.row_output_tokens;
      entry.reasoning_thinking_tokens += row.row_thinking_tokens;
      entry.reasoning_total_tokens += row.row_total_tokens;
      if (row.token_model) entry.reasoningModels.add(row.token_model);
    } else if (row.token_role === 'decisions') {
      entry.decisions_total_tokens += row.row_total_tokens;
    }
    entry.combined_total_tokens += row.row_total_tokens;

    const tag = `[${row.verdict}] ${row.hud_headline}`;
    if (['geo_hazard', 'geo', 'connectivity_zoning'].includes(row.domain)) entry.geoFlags.push(tag);
    else if (['vaastu', 'room_usability', 'floor_plan', 'tower_floor_plate'].includes(row.domain)) entry.vaastuRoomFlags.push(tag);
    else if (['noc_clearance', 'land_title', 'noc_legal', 'approvals_permits', 'engineering_safety'].includes(row.domain)) entry.nocLegalFlags.push(tag);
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
      reasoning_input_tokens: entry.reasoning_input_tokens,
      reasoning_output_tokens: entry.reasoning_output_tokens,
      reasoning_thinking_tokens: entry.reasoning_thinking_tokens,
      reasoning_total_tokens: entry.reasoning_total_tokens,
      decisions_total_tokens: (() => {
        const live = decisionsByProject?.get?.(entry.project_id)?.totalTokens;
        return Number.isFinite(live) ? Math.max(entry.decisions_total_tokens, live) : entry.decisions_total_tokens;
      })(),
      combined_total_tokens: (() => {
        const live = decisionsByProject?.get?.(entry.project_id)?.totalTokens;
        const decTok = Number.isFinite(live) ? Math.max(entry.decisions_total_tokens, live) : entry.decisions_total_tokens;
        return entry.reasoning_total_tokens + decTok;
      })(),
      reasoning_models: [...entry.reasoningModels].join('|'),
    });
  }
  return summaries;
}

export function formatIntelSummaryCsv(rows = [], options = undefined) {
  const summaries = buildProjectIntelSummaries(rows, options);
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
  const empty = {
    exists: false,
    completedProjectIds: new Set(),
    completedFactIds: new Set(),
    completedDocIdsByProject: new Map(),
    failedDocLabelsByProject: new Map(),
    completedSectionsByProject: new Map(),
    existingRows: [],
    endsWithNewline: true,
  };
  if (!csvPath || !existsSync(csvPath)) return empty;
  const raw = await readFile(csvPath, 'utf8');
  if (!raw.trim()) return empty;
  const parsed = parseCsv(raw);
  if (parsed.length <= 1) {
    return { ...empty, exists: true, endsWithNewline: raw.endsWith('\n') || raw.endsWith('\r') };
  }

  const headers = parsed[0].map((h) => h.trim());
  const idxMap = new Map(headers.map((h, i) => [h, i]));
  const get = (cells, col) => {
    const idx = idxMap.get(col);
    return idx === undefined ? '' : cells[idx] ?? '';
  };

  const completedProjectIds = new Set();
  const completedFactIds = new Set();
  const completedDocIdsByProject = new Map();
  const failedDocLabelsByProject = new Map();
  const completedSectionsByProject = new Map();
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

    if (!completedDocIdsByProject.has(projectId)) completedDocIdsByProject.set(projectId, new Set());
    if (!failedDocLabelsByProject.has(projectId)) failedDocLabelsByProject.set(projectId, new Set());
    if (!completedSectionsByProject.has(projectId)) completedSectionsByProject.set(projectId, new Set());

    if (row.entity_type === 'extraction' && row.verdict === 'MISSING') {
      const m = row.spoken_answer.match(/\([^/]+\/\s*([^)]+?)(?:\s+p\.[0-9-]+)?\)\s*:/);
      if (m?.[1]) failedDocLabelsByProject.get(projectId).add(m[1].trim());
      if (/Cross-document synthesis/i.test(row.spoken_answer)) {
        failedDocLabelsByProject.get(projectId).add('__synthesis__');
      }
    } else {
      if (row.entity_type === 'document' && row.source_doc_id && row.source_type !== 'api_record') {
        completedDocIdsByProject.get(projectId).add(row.source_doc_id);
      }
      if (row.source_type === 'api_record' && row.entity_id === 'project_metrics') completedSectionsByProject.get(projectId).add('site_meta');
      if (['master_plan', 'master_plan_3d_render', 'satellite_image', 'tower_elevation', 'exterior_render', 'amenity'].includes(row.source_type)) completedSectionsByProject.get(projectId).add('site_images');
      if (row.domain === 'geo_hazard' && row.source_type !== 'api_record') completedSectionsByProject.get(projectId).add('geo');
      if (row.source_type === 'floor_plan') completedSectionsByProject.get(projectId).add('floor_plan');
      if (row.source_type === 'synthesis') completedSectionsByProject.get(projectId).add('synthesis');
    }
  }

  return {
    exists: true,
    completedProjectIds,
    completedFactIds,
    completedDocIdsByProject,
    failedDocLabelsByProject,
    completedSectionsByProject,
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
  if (!existsSync(reportsDir)) return { goodByProject, badImageIds, sourceFileName: null };

  const entries = await readdir(reportsDir, { withFileTypes: true });
  const candidates = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.csv')) continue;
    if (e.name.startsWith('polygon-floor-plans-') || e.name.startsWith('projects-analysis-')) {
      const full = path.join(reportsDir, e.name);
      const st = await stat(full);
      candidates.push({ full, fileName: e.name, mtimeMs: st.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) return { goodByProject, badImageIds, sourceFileName: null };

  let sourceFileName = null;
  try {
    const raw = await readFile(candidates[0].full, 'utf8');
    const parsed = parseCsv(raw);
    if (parsed.length <= 1) return { goodByProject, badImageIds, sourceFileName: null };
    sourceFileName = candidates[0].fileName;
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
  return { goodByProject, badImageIds, sourceFileName };
}

/**
 * Loads Decisions-verified RERA file types from the newest `rera-files-*.csv` in `reportsDir` (if present).
 * Filename-rule rows are ignored so all classifications come strictly from Gemini Decisions API.
 */
async function loadClassifiedReraCache(reportsDir = path.resolve(process.cwd(), 'reports')) {
  const byDocId = new Map();
  if (!existsSync(reportsDir)) return { byDocId, sourceFileName: null };

  const entries = await readdir(reportsDir, { withFileTypes: true });
  const candidates = [];
  for (const e of entries) {
    if (e.isFile() && e.name.startsWith('rera-files-') && e.name.endsWith('.csv')) {
      const full = path.join(reportsDir, e.name);
      const st = await stat(full);
      candidates.push({ full, fileName: e.name, mtimeMs: st.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) return { byDocId, sourceFileName: null };

  let sourceFileName = null;
  try {
    const raw = await readFile(candidates[0].full, 'utf8');
    const parsed = parseCsv(raw);
    if (parsed.length <= 1) return { byDocId, sourceFileName: null };
    sourceFileName = candidates[0].fileName;
    const headers = parsed[0].map((h) => h.trim());
    const docIdx = headers.indexOf('document_id');
    const grpIdx = headers.indexOf('category_group');
    const typeIdx = headers.indexOf('document_type');
    const statusIdx = headers.indexOf('status');
    const methodIdx = headers.indexOf('classification_method');
    for (let i = 1; i < parsed.length; i++) {
      const row = parsed[i];
      if (statusIdx >= 0 && row[statusIdx] !== 'ok') continue;
      const docId = row[docIdx]?.trim();
      const documentType = row[typeIdx]?.trim();
      const categoryGroup = row[grpIdx]?.trim();
      const method = methodIdx >= 0 ? row[methodIdx]?.trim() || '' : '';
      // Trust only Gemini Decisions classifications (plus confirmed broken/empty files).
      if (method && !method.startsWith('gemini_') && documentType !== BROKEN_FILE_LABEL) continue;
      if (docId && documentType) {
        byDocId.set(docId, { categoryGroup, documentType, classificationMethod: method || 'cached_decisions' });
      }
    }
  } catch {
    // Optional hint index.
  }
  return { byDocId, sourceFileName };
}

export async function loadClassifiedReraIndex(reportsDir = path.resolve(process.cwd(), 'reports')) {
  const { byDocId } = await loadClassifiedReraCache(reportsDir);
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
      const inputTokens = Number(response.usageMetadata?.promptTokenCount) || 0;
      const outputTokens = Number(response.usageMetadata?.candidatesTokenCount) || 0;
      const reasoningTokens = Number(response.usageMetadata?.thoughtsTokenCount) || 0;
      const totalTokens = Number(response.usageMetadata?.totalTokenCount) || (inputTokens + outputTokens + reasoningTokens);
      return {
        data: parsed,
        inputTokens,
        outputTokens,
        reasoningTokens,
        totalTokens,
        model: targetModel,
        role: 'reasoning',
      };
    };

    return withRetries(async () => {
      try {
        return await executeWithModel(activeModel);
      } catch (err) {
        const { status } = extractErrorDetails(err);
        if (isFatalBillingOrAuthError(err)) {
          if (!err.status) err.status = /401|UNAUTHENTICATED|API_KEY_INVALID|API key not valid/i.test(String(err.message || '')) ? 401 : 402;
          throw err;
        }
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
 * OpenAI-compatible multimodal structured JSON caller (OpenAI `gpt-6.2-astra`, DeepSeek `deepseek-flash`, etc.).
 */
export function createOpenAiJsonCaller({
  apiKey,
  baseUrl = DEFAULT_OPENAI_BASE_URL,
  model = DEFAULT_OPENAI_INTEL_MODEL,
  reasoningEffort = '',
  providerLabel = 'OpenAI',
  includeImageDetail = true,
  fetchImpl = fetch,
  timeoutMs = 120000,
} = {}) {
  const endpoint = `${String(baseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '')}/chat/completions`;
  let sendTemperature = true;
  let sendReasoningEffort = Boolean(reasoningEffort);
  let sendImageDetail = Boolean(includeImageDetail);

  const buildMessages = (systemInstruction, parts) => {
    const userContent = parts.map((p) => {
      if (typeof p === 'string') return { type: 'text', text: p };
      if (p.text !== undefined) return { type: 'text', text: String(p.text) };
      if (p.bytes && p.mimeType) {
        const b64 = Buffer.from(p.bytes).toString('base64');
        const imageUrl = { url: `data:${p.mimeType};base64,${b64}` };
        if (sendImageDetail) imageUrl.detail = 'high';
        return { type: 'image_url', image_url: imageUrl };
      }
      return p;
    });
    const messages = [];
    if (systemInstruction) {
      messages.push({ role: 'system', content: String(systemInstruction) });
    }
    messages.push({ role: 'user', content: userContent });
    return messages;
  };

  return async function callOpenAiJson({ systemInstruction, parts }) {
    if (!apiKey) {
      throw new Error(`${providerLabel} API key is not configured`);
    }

    const execute = async () => {
      const body = {
        model,
        messages: buildMessages(systemInstruction, parts),
        response_format: { type: 'json_object' },
      };
      if (sendTemperature) body.temperature = 0.15;
      if (sendReasoningEffort && reasoningEffort) body.reasoning_effort = reasoningEffort;

      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw makeHttpError(`${providerLabel} request transport failed: ${err?.message || err}`, 503);
      }

      const rawText = await res.text();
      if (!res.ok) {
        // Retry once without optional params if the selected model/provider rejects them.
        if (res.status === 400 && /temperature/i.test(rawText) && sendTemperature) {
          sendTemperature = false;
          return execute();
        }
        if (res.status === 400 && /reasoning_effort/i.test(rawText) && sendReasoningEffort) {
          sendReasoningEffort = false;
          return execute();
        }
        if (res.status === 400 && /detail/i.test(rawText) && sendImageDetail) {
          sendImageDetail = false;
          return execute();
        }
        const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers?.get?.('retry-after')) : 0;
        const err = makeHttpError(`${providerLabel} API returned HTTP ${res.status}: ${rawText.slice(0, 400)}`, res.status, retryAfterMs);
        if (isFatalBillingOrAuthError(err) && res.status === 429) {
          err.status = 402;
        }
        throw err;
      }

      let payload;
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new Error(`${providerLabel} API returned non-JSON envelope for ${model}`);
      }
      const messageContent = payload?.choices?.[0]?.message?.content;
      const text = Array.isArray(messageContent)
        ? messageContent.map((c) => c?.text ?? '').join('')
        : String(messageContent ?? '');
      const parsed = parseLooseJson(text);
      if (!parsed) {
        throw new Error(`${providerLabel} model ${model} returned non-JSON output`);
      }

      const inputTokens = Number(payload?.usage?.prompt_tokens) || 0;
      const outputTokens = Number(payload?.usage?.completion_tokens) || 0;
      const reasoningTokens = Number(payload?.usage?.completion_tokens_details?.reasoning_tokens) || 0;
      const totalTokens = Number(payload?.usage?.total_tokens) || (inputTokens + outputTokens);
      return {
        data: parsed,
        inputTokens,
        outputTokens,
        reasoningTokens,
        totalTokens,
        model: payload?.model || model,
        role: 'reasoning',
      };
    };

    return withRetries(async () => {
      try {
        return await execute();
      } catch (err) {
        if (isFatalBillingOrAuthError(err)) {
          if (!err.status || err.status === 429) {
            err.status = /401|invalid_api_key|Incorrect API key|authentication fails|UNAUTHENTICATED/i.test(String(err.message || '')) ? 401 : 402;
          }
          throw err;
        }
        throw err;
      }
    });
  };
}

/**
 * DeepSeek multimodal structured JSON caller (`deepseek-flash` via `https://api.deepseek.com/chat/completions`).
 */
export function createDeepSeekJsonCaller({
  apiKey,
  baseUrl = DEFAULT_DEEPSEEK_BASE_URL,
  model = DEFAULT_DEEPSEEK_INTEL_MODEL,
  fetchImpl = fetch,
  timeoutMs = 120000,
} = {}) {
  return createOpenAiJsonCaller({
    apiKey,
    baseUrl,
    model,
    providerLabel: 'DeepSeek',
    includeImageDetail: false,
    fetchImpl,
    timeoutMs,
  });
}

export function getAvailableIntelProviders(env = process.env) {
  return {
    deepseek: {
      configured: Boolean(env.DEEPSEEK_API_KEY?.trim()),
      defaultModel: env.DEEPSEEK_INTEL_MODEL?.trim() || DEFAULT_DEEPSEEK_INTEL_MODEL,
    },
    openai: {
      configured: Boolean(env.OPENAI_API_KEY?.trim()),
      defaultModel: env.OPENAI_INTEL_MODEL?.trim() || DEFAULT_OPENAI_INTEL_MODEL,
    },
    gemini: {
      configured: Boolean(env.GEMINI_INTEL_API_KEY?.trim()),
      defaultModel: env.GEMINI_INTEL_MODEL?.trim() || DEFAULT_INTEL_MODEL,
    },
    gemini_decisions: {
      configured: Boolean(env.GEMINI_API_KEY?.trim()),
      defaultModel: env.GEMINI_INTEL_MODEL?.trim() || DEFAULT_INTEL_MODEL,
    },
  };
}

function inferProviderFromModel(model = '') {
  const m = String(model || '').trim().toLowerCase();
  if (!m) return '';
  if (m.startsWith('deepseek')) return 'deepseek';
  if (m.startsWith('gpt-') || /^o\d/.test(m)) return 'openai';
  if (m.startsWith('gemini')) return 'gemini';
  return '';
}

/**
 * Resolves the reasoning provider config from env.
 * `GEMINI_API_KEY` (the Decisions API key) is ONLY used when `providerOverride`
 * (or `INTEL_PROVIDER`) is explicitly set to `'gemini_decisions'` — Auto mode
 * NEVER falls back to `GEMINI_API_KEY`.
 */
export function resolveIntelReasoningConfig(env = process.env, { providerOverride = '', modelOverride = '' } = {}) {
  const deepSeekKey = env.DEEPSEEK_API_KEY?.trim();
  const openAiKey = env.OPENAI_API_KEY?.trim();
  const geminiIntelKey = env.GEMINI_INTEL_API_KEY?.trim();
  const geminiDecisionsKey = env.GEMINI_API_KEY?.trim();

  const build = (provider) => {
    if (provider === 'deepseek' && deepSeekKey) {
      return {
        provider: 'deepseek',
        apiKey: deepSeekKey,
        baseUrl: env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL,
        model: modelOverride || env.DEEPSEEK_INTEL_MODEL?.trim() || DEFAULT_DEEPSEEK_INTEL_MODEL,
        reasoningEffort: '',
      };
    }
    if (provider === 'openai' && openAiKey) {
      return {
        provider: 'openai',
        apiKey: openAiKey,
        baseUrl: env.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL,
        model: modelOverride || env.OPENAI_INTEL_MODEL?.trim() || DEFAULT_OPENAI_INTEL_MODEL,
        reasoningEffort: env.OPENAI_REASONING_EFFORT?.trim() || '',
      };
    }
    if (provider === 'gemini' && geminiIntelKey) {
      return {
        provider: 'gemini',
        apiKey: geminiIntelKey,
        baseUrl: '',
        model: modelOverride || env.GEMINI_INTEL_MODEL?.trim() || DEFAULT_INTEL_MODEL,
        reasoningEffort: '',
      };
    }
    if (provider === 'gemini_decisions' && geminiDecisionsKey) {
      return {
        provider: 'gemini_decisions',
        apiKey: geminiDecisionsKey,
        baseUrl: '',
        model: modelOverride || env.GEMINI_INTEL_MODEL?.trim() || DEFAULT_INTEL_MODEL,
        reasoningEffort: '',
      };
    }
    return null;
  };

  const explicit = String(providerOverride || '').trim().toLowerCase();
  if (explicit && INTEL_PROVIDERS.includes(explicit)) {
    return build(explicit);
  }

  const inferred = inferProviderFromModel(modelOverride);
  if (inferred) {
    const picked = build(inferred);
    if (picked) return picked;
  }

  const envPreferred = String(env.INTEL_PROVIDER || '').trim().toLowerCase();
  if (envPreferred && INTEL_PROVIDERS.includes(envPreferred)) {
    return build(envPreferred);
  }

  return build('deepseek') || build('openai') || build('gemini') || null;
}

function buildProofMeta(cropped, baseCaption = '') {
  if (!cropped) return { caption: '', jsonMeta: {} };
  const note = cropped.sourceNote || '';
  const cleanBase = String(baseCaption || '').trim();
  const caption = cleanBase
    ? (note && !cleanBase.includes('Cut from ') ? `${cleanBase} — ${note}` : cleanBase)
    : note;
  return {
    caption,
    jsonMeta: {
      proof_source_note: note,
      proof_annotated: Boolean(cropped.annotated),
      proof_annotations_count: cropped.annotationsCount ?? 0,
      proof_annotation_notes: Array.isArray(cropped.annotationNotes) ? cropped.annotationNotes : [],
      proof_total_pages: cropped.totalPages ?? null,
    },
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

  // 4. FSI / FAR, Ground Coverage & Built-Up Area (`sharon`, `master_plan`)
  const fsiAllowed = numeric(p.fsi_allowed);
  const fsiConsumed = numeric(p.fsi_consumed);
  const groundCovPct = numeric(p.ground_coverage_pct);
  const totalBuaSqm = numeric(p.total_built_up_area_sqm);
  if (Number.isFinite(fsiAllowed) || Number.isFinite(fsiConsumed) || Number.isFinite(groundCovPct) || Number.isFinite(totalBuaSqm)) {
    const buaSqft = Number.isFinite(totalBuaSqm) && totalBuaSqm > 0 ? Math.round(totalBuaSqm * 10.7639) : null;
    const fsiRatio = Number.isFinite(fsiAllowed) && fsiAllowed > 0 && Number.isFinite(fsiConsumed) ? Math.round((fsiConsumed / fsiAllowed) * 100) : null;
    const verdict =
      (Number.isFinite(groundCovPct) && groundCovPct > 35) || (Number.isFinite(fsiRatio) && fsiRatio > 105)
        ? 'WATCH'
        : Number.isFinite(groundCovPct) && groundCovPct <= 25
          ? 'GOOD'
          : 'INFO';
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_metrics',
        entity_label: 'FSI, Ground Coverage & Built-Up Area',
        agent_id: 'sharon',
        domain: 'master_plan',
        fact_key: 'site.fsi_and_ground_coverage',
        question_intents: 'fsi|far|ground coverage|built up area|footprint|open land|density',
        verdict,
        severity: verdict === 'WATCH' ? 2 : 1,
        confidence: 0.96,
        structured_json: {
          fsi_allowed: Number.isFinite(fsiAllowed) ? fsiAllowed : null,
          fsi_consumed: Number.isFinite(fsiConsumed) ? fsiConsumed : null,
          fsi_utilization_pct: fsiRatio,
          ground_coverage_pct: Number.isFinite(groundCovPct) ? groundCovPct : null,
          total_built_up_area_sqm: Number.isFinite(totalBuaSqm) ? totalBuaSqm : null,
          total_built_up_area_sqft: buaSqft,
        },
        hud_headline: `FSI ${Number.isFinite(fsiConsumed) ? fsiConsumed : '?'}/${Number.isFinite(fsiAllowed) ? fsiAllowed : '?'} · ${Number.isFinite(groundCovPct) ? `${groundCovPct}%` : '?'} ground cover`.slice(0, 64),
        spoken_answer: [
          Number.isFinite(fsiAllowed) || Number.isFinite(fsiConsumed)
            ? `${projectName} consumes FSI ${Number.isFinite(fsiConsumed) ? fsiConsumed : 'unknown'} against ${Number.isFinite(fsiAllowed) ? fsiAllowed : 'unknown'} allowed${fsiRatio !== null ? ` (${fsiRatio}% utilized)` : ''}.`
            : '',
          Number.isFinite(groundCovPct) ? `Tower footprints cover ${groundCovPct}% of the land parcel.` : '',
          buaSqft ? `Total built-up area is ${buaSqft.toLocaleString()} sqft (${Math.round(totalBuaSqm).toLocaleString()} sqm).` : '',
        ].filter(Boolean).join(' '),
        buyer_verify_q: Number.isFinite(fsiRatio) && fsiRatio > 100
          ? 'Verify premium FAR payment and BBMP sanction covering consumed FSI above base limit.'
          : 'Cross-check FSI and ground coverage against the approved Plan Sanction drawing.',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  // 5. Clubhouse & Gated Community (`sharon`, `amenities_common`)
  const clubhouseSqm = numeric(p.clubhouse_area_sqm);
  const hasClubhouse = typeof p.clubhouse === 'boolean' ? p.clubhouse : null;
  const isGated = typeof p.is_gated_community === 'boolean' ? p.is_gated_community : null;
  if ((Number.isFinite(clubhouseSqm) && clubhouseSqm > 0) || hasClubhouse !== null || isGated !== null) {
    const clubhouseSqft = Number.isFinite(clubhouseSqm) && clubhouseSqm > 0 ? Math.round(clubhouseSqm * 10.7639) : null;
    const sqftPerUnit = clubhouseSqft && Number.isFinite(totalUnits) && totalUnits > 0 ? Math.round(clubhouseSqft / totalUnits) : null;
    const verdict = sqftPerUnit !== null ? (sqftPerUnit >= 80 ? 'GOOD' : sqftPerUnit < 40 ? 'WATCH' : 'INFO') : hasClubhouse === true ? 'GOOD' : 'INFO';
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_metrics',
        entity_label: 'Clubhouse & Gated Setup',
        agent_id: 'sharon',
        domain: 'amenities_common',
        fact_key: 'amenities.clubhouse_and_gated',
        question_intents: 'clubhouse|clubhouse size|amenities|gated community|sqft per unit|crowding',
        verdict,
        severity: verdict === 'GOOD' || verdict === 'WATCH' ? 2 : 1,
        confidence: 0.95,
        structured_json: {
          has_clubhouse: hasClubhouse,
          clubhouse_area_sqm: Number.isFinite(clubhouseSqm) ? clubhouseSqm : null,
          clubhouse_area_sqft: clubhouseSqft,
          clubhouse_sqft_per_unit: sqftPerUnit,
          is_gated_community: isGated,
        },
        hud_headline: clubhouseSqft
          ? `Clubhouse ${clubhouseSqft.toLocaleString()} sqft${sqftPerUnit ? ` (${sqftPerUnit}/unit)` : ''}`.slice(0, 64)
          : `${hasClubhouse ? 'Clubhouse included' : 'Clubhouse unconfirmed'}${isGated ? ' · Gated' : ''}`.slice(0, 64),
        spoken_answer: [
          clubhouseSqft
            ? `${projectName} includes a ${clubhouseSqft.toLocaleString()} sqft clubhouse (${Math.round(clubhouseSqm).toLocaleString()} sqm)${sqftPerUnit ? `, working out to ~${sqftPerUnit} sqft per unit across ${totalUnits} homes` : ''}.`
            : hasClubhouse === true
              ? `${projectName} lists a clubhouse, though its exact area isn't recorded in the project summary.`
              : hasClubhouse === false
                ? `${projectName} does not list a dedicated clubhouse in project metadata.`
                : '',
          isGated === true ? 'Configured as a gated community.' : isGated === false ? 'Not marked as a gated community.' : '',
        ].filter(Boolean).join(' '),
        buyer_verify_q: 'Confirm whether clubhouse membership and fit-out charges are included or billed separately in the ATS.',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  // 6. Climate, Sunlight & Altitude (`karthik`, `connectivity_zoning`)
  const sunHours = numeric(p.avg_annual_direct_sun_hours);
  const summerAlt = numeric(p.summer_noon_sun_altitude_deg);
  const winterAlt = numeric(p.winter_noon_sun_altitude_deg);
  const altitudeM = numeric(p.city_altitude_m);
  const climateZone = p.city_climate_zone ? String(p.city_climate_zone).trim() : '';
  if (Number.isFinite(sunHours) || Number.isFinite(summerAlt) || Number.isFinite(winterAlt) || Number.isFinite(altitudeM) || climateZone) {
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_climate',
        entity_label: 'Climate, Sunlight & Solar Angles',
        agent_id: 'karthik',
        domain: 'connectivity_zoning',
        fact_key: 'geo.climate_and_sunlight',
        question_intents: 'sunlight|climate|heat|sun altitude|summer sun|winter sun|altitude|microclimate',
        verdict: 'INFO',
        severity: 1,
        confidence: 0.9,
        structured_json: {
          avg_annual_direct_sun_hours: Number.isFinite(sunHours) ? sunHours : null,
          summer_noon_sun_altitude_deg: Number.isFinite(summerAlt) ? summerAlt : null,
          winter_noon_sun_altitude_deg: Number.isFinite(winterAlt) ? winterAlt : null,
          city_altitude_m: Number.isFinite(altitudeM) ? altitudeM : null,
          city_climate_zone: climateZone || null,
          satellite_image_date: p.satellite_image_date || null,
        },
        hud_headline: `${climateZone || 'Site climate'}${Number.isFinite(sunHours) ? ` · ${Math.round(sunHours)} sun hrs/yr` : ''}`.slice(0, 64),
        spoken_answer: [
          climateZone ? `${projectName} sits in a ${climateZone} climate zone` : `${projectName} climate profile`,
          Number.isFinite(altitudeM) ? `at ~${Math.round(altitudeM)} m elevation` : '',
          Number.isFinite(sunHours) ? `receiving ~${Math.round(sunHours)} direct sun hours annually` : '',
          Number.isFinite(summerAlt) && Number.isFinite(winterAlt)
            ? `(noon solar altitude ${summerAlt}° summer / ${winterAlt}° winter, favoring shaded north-facing glass and deep balconies on west/south faces).`
            : '.',
        ].filter(Boolean).join(' ').replace(' .', '.'),
        buyer_verify_q: '',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  // 7. Project Scale, GDC & Phases (`simran`, `promoter_financials`)
  const gdcCrore = numeric(p.estimated_gdc_crore);
  const totalPhases = numeric(p.total_phases);
  const avgUnitSqm = numeric(p.avg_unit_size_sqm);
  const bhkTypes = Array.isArray(p.bhk_types_offered) ? p.bhk_types_offered : p.bhk_types_offered ? [String(p.bhk_types_offered)] : [];
  if (Number.isFinite(gdcCrore) || Number.isFinite(avgUnitSqm) || (Number.isFinite(totalPhases) && totalPhases > 1) || bhkTypes.length > 0) {
    const avgUnitSqft = Number.isFinite(avgUnitSqm) && avgUnitSqm > 0 ? Math.round(avgUnitSqm * 10.7639) : null;
    const gdcPerUnitLakhs = Number.isFinite(gdcCrore) && Number.isFinite(totalUnits) && totalUnits > 0
      ? Math.round((gdcCrore * 100) / totalUnits)
      : null;
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_metrics',
        entity_label: 'Project Scale, GDC & Unit Sizing',
        agent_id: 'simran',
        domain: 'promoter_financials',
        fact_key: 'finance.project_scale_gdc',
        question_intents: 'project size|gdc|development value|avg unit size|bhk types|phases|ticket size',
        verdict: 'INFO',
        severity: 1,
        confidence: 0.9,
        structured_json: {
          estimated_gdc_crore: Number.isFinite(gdcCrore) ? gdcCrore : null,
          implied_gdc_lakhs_per_unit: gdcPerUnitLakhs,
          total_phases: Number.isFinite(totalPhases) ? totalPhases : null,
          avg_unit_size_sqm: Number.isFinite(avgUnitSqm) ? avgUnitSqm : null,
          avg_unit_size_sqft: avgUnitSqft,
          bhk_types_offered: bhkTypes,
        },
        hud_headline: [
          Number.isFinite(gdcCrore) ? `Est. GDC ₹${gdcCrore} Cr` : '',
          avgUnitSqft ? `Avg ${avgUnitSqft} sqft` : '',
          Number.isFinite(totalPhases) && totalPhases > 1 ? `${totalPhases} phases` : '',
        ].filter(Boolean).join(' · ').slice(0, 64) || 'Project scale summary',
        spoken_answer: [
          Number.isFinite(gdcCrore) ? `Estimated gross development cost is ₹${gdcCrore} Cr${gdcPerUnitLakhs ? ` (~₹${gdcPerUnitLakhs}L/unit)` : ''}.` : '',
          avgUnitSqft ? `Average unit size is ${avgUnitSqft} sqft (${Math.round(avgUnitSqm)} sqm).` : '',
          bhkTypes.length ? `Configurations offered: ${bhkTypes.join(', ')}.` : '',
          Number.isFinite(totalPhases) ? `Planned across ${totalPhases} phase${totalPhases === 1 ? '' : 's'}.` : '',
        ].filter(Boolean).join(' '),
        buyer_verify_q: Number.isFinite(totalPhases) && totalPhases > 1
          ? 'Verify which amenities and land share belong exclusively to your phase vs shared across future phases.'
          : '',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  // 8. Construction System & Project Type (`riya`, `project_specs`)
  const constructionType = p.construction_type ? String(p.construction_type).trim() : '';
  const projectType = p.project_type ? String(p.project_type).trim() : '';
  const projectCategory = p.project_category ? String(p.project_category).trim() : '';
  const projectStatus = p.project_status ? String(p.project_status).trim() : '';
  if (constructionType || projectType || projectCategory || projectStatus) {
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_metrics',
        entity_label: 'Construction System & Project Classification',
        agent_id: 'riya',
        domain: 'project_specs',
        fact_key: 'project.construction_and_specs',
        question_intents: 'mivan|rcc|construction type|project status|category|apartment|villa|floors',
        verdict: 'INFO',
        severity: 1,
        confidence: 0.94,
        structured_json: {
          construction_type: constructionType || null,
          project_type: projectType || null,
          project_category: projectCategory || null,
          project_status: projectStatus || null,
          total_floors_min: Number.isFinite(numeric(p.total_floors_min)) ? numeric(p.total_floors_min) : null,
          total_floors_max: Number.isFinite(maxFloors) ? maxFloors : null,
        },
        hud_headline: [constructionType || projectType || projectCategory, projectStatus].filter(Boolean).join(' · ').slice(0, 64) || 'Project classification',
        spoken_answer: [
          `${projectName} is classified as ${[projectCategory, projectType].filter(Boolean).join(' ') || 'residential'}`,
          projectStatus ? `(status: ${projectStatus})` : '',
          constructionType ? `using ${constructionType} construction.` : '.',
        ].filter(Boolean).join(' ').replace(' .', '.'),
        buyer_verify_q: /mivan|monolithic|shear/i.test(constructionType)
          ? 'Note: Mivan/shear-wall construction limits post-handover internal wall modifications — confirm layout flexibility.'
          : '',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  // 9. Detailed Milestone & RERA Validity Timeline (`sana`, `approvals_permits`)
  const launchDate = p.launch_date || null;
  const reraRegDate = p.rera_registration_date || null;
  const reraExpiryDate = p.rera_expiry_date || null;
  const firstApproval = p.rera_first_approval_date || null;
  const commPos = p.possession_date_committed || null;
  const revPos = p.possession_date_revised || null;
  const expPos = p.expected_possession_date || null;
  if (launchDate || reraRegDate || reraExpiryDate || firstApproval || commPos || revPos || expPos) {
    const reraExpired = reraExpiryDate && Date.parse(reraExpiryDate) < Date.now() && !p.completion_certificate_obtained;
    const targetAfterReraExpiry = reraExpiryDate && (revPos || expPos) && Date.parse(revPos || expPos) > Date.parse(reraExpiryDate);
    const verdict = reraExpired ? 'RISK' : targetAfterReraExpiry || revPos ? 'WATCH' : 'INFO';
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'project',
        entity_id: 'project_rera_meta',
        entity_label: 'Launch, RERA Validity & Possession Timeline',
        agent_id: 'sana',
        domain: 'approvals_permits',
        fact_key: 'legal.timeline_milestones',
        question_intents: 'launch date|rera validity|rera expiry|possession timeline|delay|completion date',
        verdict,
        severity: verdict === 'RISK' ? 3 : verdict === 'WATCH' ? 2 : 1,
        confidence: 0.95,
        structured_json: {
          launch_date: launchDate,
          rera_first_approval_date: firstApproval,
          rera_registration_date: reraRegDate,
          rera_expiry_date: reraExpiryDate,
          possession_date_committed: commPos,
          possession_date_revised: revPos,
          expected_possession_date: expPos,
          possession_started: Boolean(p.possession_started),
          completion_certificate_obtained: Boolean(p.completion_certificate_obtained),
        },
        hud_headline: reraExpired
          ? `RERA registration expired (${String(reraExpiryDate).slice(0, 10)})`
          : `RERA valid till ${reraExpiryDate ? String(reraExpiryDate).slice(0, 10) : 'unlisted'}`.slice(0, 64),
        spoken_answer: [
          launchDate ? `Launched ${String(launchDate).slice(0, 10)}.` : '',
          reraRegDate ? `RERA registered ${String(reraRegDate).slice(0, 10)}.` : '',
          reraExpiryDate ? `RERA expiry: ${String(reraExpiryDate).slice(0, 10)}.` : '',
          commPos ? `Committed possession: ${String(commPos).slice(0, 10)}.` : '',
          revPos ? `Revised possession: ${String(revPos).slice(0, 10)}.` : '',
          expPos && expPos !== commPos && expPos !== revPos ? `Expected possession: ${String(expPos).slice(0, 10)}.` : '',
        ].filter(Boolean).join(' '),
        buyer_verify_q: reraExpired || targetAfterReraExpiry || revPos
          ? 'Verify the current RERA extension order and whether buyer delay compensation accrues from the original date.'
          : '',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: projectId,
      }),
    );
  }

  return rows;
}

/**
 * Deterministic unit-mix and per-unit-type efficiency facts (including unit types without plan images).
 */
export function extractDeterministicUnitTypeInsights({ projectId, projectName, tier, detail }) {
  const unitTypes = Array.isArray(detail?.unit_types) ? detail.unit_types : [];
  const totalInstances = Number(detail?.meta?.unit_instances_total);
  const rows = [];
  if (unitTypes.length === 0 && !Number.isFinite(totalInstances)) return rows;

  const facingCounts = {};
  const configs = [];
  const efficiencies = [];
  for (const unit of unitTypes) {
    const label = unit.unit_type_name || unit.configuration || (unit.bedroom_count ? `${unit.bedroom_count} BHK` : 'Unit');
    const carpetSqm = Number(unit.carpet_area_sqm);
    const sbaSqm = Number(unit.super_built_up_area_sqm);
    const carpetSqft = Number.isFinite(carpetSqm) && carpetSqm > 0 ? Math.round(carpetSqm * 10.7639) : null;
    const sbaSqft = Number.isFinite(sbaSqm) && sbaSqm > 0 ? Math.round(sbaSqm * 10.7639) : null;
    const effPct = carpetSqft && sbaSqft ? Math.round((carpetSqft / sbaSqft) * 1000) / 10 : null;
    const facing = unit.unit_primary_facing ? String(unit.unit_primary_facing).trim() : '';
    if (facing) facingCounts[facing] = (facingCounts[facing] || 0) + 1;
    if (effPct !== null) efficiencies.push(effPct);
    configs.push(label);

    const entityId = unit.unit_type_id || `unit_${normalizeFactKey(label)}`;
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'unit_type',
        entity_id: entityId,
        entity_label: [label, sbaSqft ? `${sbaSqft} sqft SBA` : '', facing ? `${facing}-facing` : ''].filter(Boolean).join(' · '),
        agent_id: 'ananya',
        domain: 'room_usability',
        fact_key: 'unit.metrics_summary',
        question_intents: 'carpet area|super built up|efficiency|loading|bathrooms|balcony|foyer|facing|bhk',
        verdict: effPct !== null ? (effPct < 60 ? 'WATCH' : effPct >= 70 ? 'GOOD' : 'INFO') : 'INFO',
        severity: effPct !== null && (effPct < 60 || effPct >= 70) ? 2 : 1,
        confidence: 0.96,
        structured_json: {
          unit_type_id: unit.unit_type_id || null,
          configuration: unit.configuration || null,
          bedroom_count: unit.bedroom_count ?? null,
          bathroom_count: unit.bathroom_count ?? null,
          balcony_count: unit.balcony_count ?? null,
          foyer: unit.foyer ?? null,
          primary_facing: facing || null,
          carpet_sqft: carpetSqft,
          sba_sqft: sbaSqft,
          carpet_to_sba_pct: effPct,
          has_floor_plan_image: Boolean(unit?.floor_plan_media?.floor_plan_image_id),
        },
        hud_headline: `${label}${effPct !== null ? ` · ${effPct}% carpet eff.` : carpetSqft ? ` · ${carpetSqft} sqft carpet` : ''}`.slice(0, 64),
        spoken_answer: [
          `${label}${facing ? ` (${facing}-facing)` : ''}:`,
          carpetSqft ? `${carpetSqft} sqft carpet` : 'carpet unlisted',
          sbaSqft ? `vs ${sbaSqft} sqft SBA${effPct !== null ? ` (${effPct}% efficiency)` : ''}.` : '.',
          [
            unit.bedroom_count ? `${unit.bedroom_count} bed` : '',
            unit.bathroom_count ? `${unit.bathroom_count} bath` : '',
            unit.balcony_count !== null && unit.balcony_count !== undefined ? `${unit.balcony_count} balcony` : '',
            unit.foyer === true ? 'has foyer' : unit.foyer === false ? 'no foyer' : '',
          ].filter(Boolean).join(', '),
        ].filter(Boolean).join(' ').replace(' .', '.'),
        buyer_verify_q: effPct !== null && effPct < 60
          ? 'Verify exact RERA carpet area vs balcony/exclusive area and super built-up loading breakup.'
          : '',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: unit.unit_type_id || projectId,
      }),
    );
  }

  const avgEff = efficiencies.length ? Math.round((efficiencies.reduce((a, b) => a + b, 0) / efficiencies.length) * 10) / 10 : null;
  rows.push(
    normalizeFactRow({
      project_id: projectId,
      project_name: projectName,
      tier,
      entity_type: 'project',
      entity_id: 'unit_mix',
      entity_label: 'Unit Mix & Inventory Summary',
      agent_id: 'riya',
      domain: 'buyer_advisory',
      fact_key: 'inventory.unit_mix_summary',
      question_intents: 'unit mix|configurations|bhk options|facing options|inventory|carpet efficiency',
      verdict: 'INFO',
      severity: 1,
      confidence: 0.96,
      structured_json: {
        unit_types_count: unitTypes.length,
        unit_instances_total: Number.isFinite(totalInstances) ? totalInstances : null,
        configurations: configs,
        facing_counts: facingCounts,
        avg_carpet_to_sba_pct: avgEff,
        units_with_floor_plan_image: unitTypes.filter((u) => Boolean(u?.floor_plan_media?.floor_plan_image_id)).length,
      },
      hud_headline: `${unitTypes.length} unit types${Number.isFinite(totalInstances) ? ` · ${totalInstances} tracked units` : ''}`.slice(0, 64),
      spoken_answer: `${projectName} catalogs ${unitTypes.length} unit types (${configs.slice(0, 6).join(', ')}${configs.length > 6 ? ', ...' : ''})${Number.isFinite(totalInstances) ? ` across ${totalInstances} tracked unit instances` : ''}${avgEff !== null ? `, averaging ${avgEff}% carpet-to-SBA efficiency` : ''}.`,
      buyer_verify_q: '',
      proof_worth_showing: false,
      source_type: 'api_record',
      source_doc_id: projectId,
    }),
  );

  return rows;
}

const DEEP_FLOOR_PLAN_SYSTEM_PROMPT = `You are Ananya, Gruha's Principal Residential Architect & Vaastu Specialist.
Perform an EXHAUSTIVE audit of this single-unit residential floor plan for multi-agent retrieval. Extract EVERY distinct, factual, buyer-useful atomic insight visible on this drawing (typically 8 to 15 findings — zero filler, zero repetition!).

CHECK ALL OF THESE:
1. COMPASS FIRST: If NO printed North arrow / compass rose exists, set "compass_present": false and emit "vaastu.compass_verified" (verdict "MISSING", proof_worth_showing false) — DO NOT guess NE/SE/SW/NW directions! If present, compute true quadrants relative to the printed North arrow.
2. VAASTU (domain: "vaastu"): main entrance quadrant & door swing, kitchen zone & cooking facing, EACH toilet/washroom quadrant, Master Bedroom zone, pooja/balcony zones, center (Brahmasthana) obstructions.
3. EVERY ROOM DIMENSION & ERGONOMICS (domain: "room_usability"): quote exact printed dimensions for Master Bedroom, Bedroom 2, Bedroom 3 (and 4 if present), Living/Dining hall, Kitchen, Utility balcony, Sit-out balconies (flag narrow <4'0" vs deep >=4'9"), Toilets (flag tiny <4'6"x7'0" or windowless/unventilated), Foyer privacy, Passage/corridor dead-space ratio, Walk-in wardrobe/dresser walls, Study/Puja/Maid room, Shared party walls, Plumbing shaft grouping, Cross-ventilation & daylight paths.
4. VISUAL PROOF: Set "proof_worth_showing": true with generous [ymin, xmin, ymax, xmax] (0..1000 ints, typically 160..450 wide/tall) framing the exact room walls, label, and printed dimension!
5. Use distinct canonical snake/dot fact_keys per finding (e.g. vaastu.compass_verified, vaastu.entrance_quadrant, vaastu.kitchen_placement, vaastu.toilet_master, vaastu.toilet_common, vaastu.master_bedroom_zone, room.master_bedroom_size, room.bedroom_2_size, room.bedroom_3_size, room.living_dining_layout, room.kitchen_utility_flow, room.balcony_depth, room.foyer_privacy, room.corridor_efficiency, room.ventilation_and_daylight, room.shafts_and_dead_space).

Return JSON:
{
  "compass_present": boolean,
  "north_points_to": "string or null",
  "findings": [
    {
      "fact_key": "domain_prefix.specific_slug",
      "domain": "vaastu | room_usability",
      "question_intents": "pipe|separated|buyer|keywords",
      "verdict": "GOOD | WATCH | RISK | INFO | MISSING",
      "severity": 1 | 2 | 3,
      "confidence": 0.0,
      "structured_data": {},
      "hud_headline": "string <= 60 chars",
      "spoken_answer": "2-3 concise grounded sentences quoting exact printed numbers/labels",
      "buyer_verify_q": "string (empty if GOOD)",
      "proof_worth_showing": boolean,
      "bbox_norm": [ymin, xmin, ymax, xmax],
      "highlight_annotations": [{"shape": "circle | rect | line", "bbox_norm": [ymin, xmin, ymax, xmax], "center": [y, x], "radius": 60, "points": [[y, x], [y, x]], "label": "short label (e.g. 'Toilet in NE', 'Main 8m pathway')", "note": "brief explanation of what is circled or traced"}],
      "proof_excerpt": "exact printed label/dimension inside box",
      "proof_caption": "customer-facing caption"
    }
  ]
}`;

const DEEP_PROJECT_IMAGE_SYSTEM_PROMPT = `You are Sharon (Master Plan / Site Livability) and Riya (Buyer Advisory / Project Specs).
Extract EVERY distinct, grounded, buyer-useful visual insight visible in the provided project image(s) (master plans, tower elevations, satellite images, exterior renders, or amenity photos).
- Clearly distinguish architectural drawings/satellite photos from marketing renders/artist impressions (mark render-only visuals as verdict "INFO" with confidence <= 0.75 and note "artist impression").
- For MASTER PLANS: extract STP/OWC/DG/transformer placement, entry/exit gates, podium traffic-free vs surface driveway, fire-tender loop, setbacks, clubhouse & pool placement, kids play area, towers/orientation, neighboring plots/roads, open space layout, sports courts, legend items.
- For TOWER ELEVATIONS / EXTERIOR RENDERS: floor count, balcony projections, glass/facade type, ground/podium level, refuge floor cues, rooftop/parapet, tower spacing.
- For SATELLITE IMAGES: surrounding land use, approach roads, open green parcels, nearby waterbodies/drains/dense structures/vacant plots.
- For AMENITY PHOTO BATCHES: each attached image is labeled image_index=1..N; set "image_index" on each finding so proof cropping targets the right image! Emit distinct facts for distinct amenities/features shown (pool, gym, clubhouse lounge, kids play, amphitheatre, courts, coworking, landscaped courts, lobby, EV bays, safety features).

Return JSON:
{
  "findings": [
    {
      "image_index": 1,
      "agent_id": "sharon | riya | karthik",
      "domain": "master_plan | amenities_common | elevation_structure | project_specs | connectivity_zoning",
      "fact_key": "short.canonical_slug",
      "question_intents": "pipe|separated|keywords",
      "verdict": "GOOD | WATCH | RISK | INFO",
      "severity": 1 | 2 | 3,
      "confidence": 0.0,
      "structured_data": {},
      "hud_headline": "string <= 60 chars",
      "spoken_answer": "1-3 crisp grounded sentences",
      "buyer_verify_q": "string (empty if pure visual info or GOOD)",
      "proof_worth_showing": boolean,
      "bbox_norm": [ymin, xmin, ymax, xmax],
      "highlight_annotations": [{"shape": "circle | rect | line", "bbox_norm": [ymin, xmin, ymax, xmax], "center": [y, x], "radius": 60, "points": [[y, x], [y, x]], "label": "short label", "note": "brief explanation (use 'circle' to circle key spots, 'line'+points for pathways/driveways/setbacks, 'rect' for zones)"}],
      "proof_excerpt": "visible label/text if any",
      "proof_caption": "customer-facing caption"
    }
  ]
}`;

const DEEP_PROFILE_CHECKLISTS = {
  noc: `DEEP NOC / CLEARANCE CHECKLIST — extract EVERY distinct fact on these page(s):
- Issuing authority, reference/order number, issue date, validity/expiry date, renewal status
- Whether this is a FINAL granted NOC vs provisional/conditional NOC vs AFFIDAVIT-IN-LIEU (flag affidavit-in-lieu as RISK/WATCH!)
- Exact sanctioned quantities: power load (kVA/MW/voltage), water supply (KLD/LPCD/source: BWSSB pipe vs borewell vs tanker vs STP treated!), sewage/STP KLD, building height (m / AMSL / floors / blocks), built-up area, DG capacity, borewell count/yield
- Mandatory conditions & buyer cost/livability impacts (builder installing substation/transformer, rainwater harvesting, dual plumbing, solar, greenbelt %, setbacks, fire hydrants/sprinklers/refuge floor, acoustic DG)
- Fees/deposits/receipts paid, dates, authority signatories, discrepancies vs project scale, restrictions/caveats.`,
  legal: `DEEP LAND TITLE / DEED / JDA / AFFIDAVIT CHECKLIST — extract EVERY distinct fact on these page(s):
- Document execution/registration number, SRO, date, parties (promoter, landowners, GPA holders, consenting witnesses)
- Survey numbers, village/hobli/taluk, khata/PID, exact land extent (acres/guntas/sqm), boundaries (N/S/E/W), kharab land
- JDA / Sharing Agreement: area or revenue share ratio (%), exact block/unit allocation, refundable/non-refundable security deposit, bank loan/mortgage permission, termination/arbitration clauses
- GPA powers: can developer sell, execute sale deeds, mortgage, obtain approvals, irrevocable status?
- Encumbrances / EC / Mortgages: bank charges, hypothecation, lis pendens, Form 15/16 period covered, release deeds
- Relinquishment/Gift Deed: road widening area, park/CA area relinquished to BDA/BBMP/authority
- Title Report / Advocate Opinion: chain-of-title span, missing link deeds, litigation/dispute findings, caveats, conditions before purchase
- Form B / Non-Litigation / Section 3 Affidavit: exact sworn statements, pending cases/claims disclosed, completion date sworn, violation disclosures.`,
  approval: `DEEP APPROVAL / LICENSE / RERA ORDER CHECKLIST — extract EVERY distinct fact on these page(s):
- Registration/license/order number, issuing authority, issue date, validity/expiry/extension dates
- Approved scope: towers/blocks, basements, stilt, podium, floors, dwelling units, FAR/FSI (base + premium), ground coverage, parking, setbacks, abutting road width
- Special conditions, bank guarantees, civic amenity/road relinquishment conditions, phase-wise approvals
- RERA notices, show-cause queries, penalty orders, extension reasons, corrigenda, OC/CC scope (full vs partial blocks/towers).`,
  ats: `DEEP AGREEMENT FOR SALE (ATS) / ALLOTMENT CHECKLIST — extract EVERY distinct fact on these page(s):
- Possession date, grace period (>6m = WATCH/RISK), force majeure definition & carve-outs
- Delay interest compensation rate (compare to RERA SBI MCLR+2% parity), buyer default interest rate
- Booking amount, cancellation/forfeiture %, refund timeline, transfer/assignment fees
- Payment milestone schedule (% by excavation/plinth/slab/finishing/handover)
- Extra/hidden charges: clubhouse, corpus fund, advance maintenance, BESCOM/BWSSB infrastructure, legal/documentation, khata, GST, stamp duty/franking, parking, floor rise, PLC, escalation clause
- Carpet area definition & tolerance %, unilateral plan/layout/specification modification rights
- Defect liability period (RERA 5 years?), structural warranty, association/RWA handover timeline, common area/terrace rights, escrow bank account details, arbitration/jurisdiction.`,
  financial: `DEEP PROMOTER FINANCIALS & COST ESTIMATE CHECKLIST — extract EVERY distinct fact on these page(s):
- Financial year / assessment year, entity name (SPV vs parent), auditor/CA/engineer name & certification date
- Estimated project cost breakup (land cost, civil/construction cost, approvals), cost incurred vs balance to complete, Form-1/2/3/5 notes
- Revenue, EBITDA/operating profit, net profit/loss, YoY trend, retained earnings / net worth / reserves
- Total borrowings, secured vs unsecured debt, named banks/NBFCs/debentures, related-party loans
- Operating cash flow, cash & bank balances, customer advances / unearned revenue, inventory/WIP, current ratio
- Auditor report: unqualified vs qualified/adverse/emphasis-of-matter/going-concern, statutory dues arrears, tax/legal contingent liabilities, defaults
- Receipts/ITR: filing status, amounts paid, challan date, authority.`,
  drawing: `DEEP ARCHITECTURAL DRAWING / MAP CHECKLIST — extract EVERY distinct fact legible on this sheet:
- Sheet title, scale, date, north arrow/compass orientation, approval stamp/signature, tower/floor label
- Master/Site plan: entry/exit gates, vehicular vs pedestrian podium, fire-tender driveway width, setbacks (N/S/E/W), STP/OWC/WTP/DG/transformer/garbage locations & proximity to towers/kids play, clubhouse/pool/courts/open space, plot dimensions, abutting road widths
- Basement/Parking floor plates: bay counts (standard/compact/EV/handicapped/two-wheeler/tandem), ramp/driveway widths, basement depth/levels, STP/pump/DG/panel rooms, lift & stair cores
- Typical/Tower floor plates: units per floor, bedroom configs per core, passenger + service lift count & unit-to-lift ratio, staircase count/width/pressurization, corridor width & daylight, refuge floors, shared walls, corner/cross-ventilated stacks, garbage chute/electrical shafts
- Elevation/Section: total building height (m), floor-to-floor height, parapet/OHT/lift room height, basement depth, podium height, facade materials
- STP Drawing: capacity (KLD), process/technology (MBBR/SBR/MBR), tanks/stages, reuse routing, sludge handling, exhaust/venting
- CDP/Village/ADLR/Google/Location map: zoning category, road widening marks, lake/rajakaluve/nala buffer zones, HT power lines, survey numbers, kharab land, approach roads, nearby landmarks.`,
  specs: `DEEP TECHNICAL SPECS / STRUCTURAL / AMENITIES / BROCHURE CHECKLIST — extract EVERY distinct fact on these page(s):
- Structural system (Mivan/RCC/shear wall/seismic zone), concrete/steel/brick specs, waterproofing
- Registered engineer/architect name, license number, validity date, structural stability attestation
- Finishing specs: flooring (living/bedrooms/toilets/balconies), doors/windows/glass, kitchen counter/sink, sanitary & CP brands, painting, false ceiling
- MEP & safety specs: electrical load per unit (kW), DG backup (kW/100%?), wiring/switches, lifts (brand/count/speed/capacity), AC provision, solar/EV charging, fire fighting/sprinklers, CCTV/intercom/access control, plumbing/STP/WTP/RWH
- Certified amenities & common areas: exact item name, count, area/dimensions, location (clubhouse/podium/terrace/tower)
- Brochure claims: stated unit count, towers, land area, open space, distances to metro/schools/IT parks/hospitals, possession promise, awards/brands (flag marketing claims as INFO/lower confidence!).`,
  generic: `Extract EVERY distinct, factual, buyer-useful atomic insight visible on these page(s) — dates, authorities, numbers, obligations, restrictions, flags, parties, and conditions.`,
};

function buildDeepReraDocSystemPrompt(profile = 'generic') {
  const checklist = DEEP_PROFILE_CHECKLISTS[profile] || DEEP_PROFILE_CHECKLISTS.generic;
  return `You are Gruha's Multi-Agent Real Estate Extraction Team:
- karthik (geo_hazard, connectivity_zoning)
- ananya (vaastu, room_usability, tower_floor_plate)
- sana (noc_clearance, land_title, approvals_permits, engineering_safety)
- sharon (master_plan, amenities_common, elevation_structure)
- simran (finance_ats, promoter_financials)
- riya (project_specs, buyer_advisory)

Inspect the provided document page(s) EXHAUSTIVELY so downstream buyer-facing AI agents can answer hundreds of granular questions accurately without re-reading the PDF.
Extract EVERY distinct, truthful, atomic buyer-useful finding present on these page(s) (typically 3 to 14 findings per batch — emit MORE when a page is dense with distinct clauses/specs/numbers, and 0 ONLY if a page is completely blank or a boilerplate cover/header with zero factual content).

${checklist}

RULES:
- Never fabricate numbers or clauses not clearly present on the attached page(s).
- Do NOT emit vague filler ("page shows text"). Every finding must contain concrete facts (numbers, dates, authorities, clauses, survey numbers, amounts, dimensions, conditions, risks, or missing items).
- Use canonical dot-separated snake_case "fact_key" values specific to the finding (e.g. "noc.bescom_sanctioned_load", "noc.bescom_substation_condition", "ats.possession_grace_period", "ats.corpus_charges", "title.survey_numbers", "fin.fy23_net_profit", "fin.bank_borrowings", "parking.basement1_ev_bays", "spec.lift_brand_and_count").
- VISUAL PROOF: Set "proof_worth_showing": true when a decisive clause, table, stamp, number, or drawing region exists on the attached image. Provide:
  1. "source_page": exact 1-indexed page number matching the label,
  2. "bbox_norm": [ymin, xmin, ymax, xmax] (0..1000 integers, generous enough to read full lines/labels),
  3. "proof_excerpt": verbatim 8-to-18 word snippet copied EXACTLY as printed (for MuPDF text search lock-on!),
  4. "highlight_annotations": array of 1-4 precise marks drawn as RED DOTTED outlines/lines on the proof image with short labels and notes — use "shape": "circle" (with "bbox_norm" or "center"+ "radius") to circle key spots, rooms, defects, dimensions, or stamps; use "shape": "line" + "points": [[y1,x1],[y2,x2],...] to trace pathways, driveways, corridors, fire-tender loops, or setback lines; use "shape": "rect" + "bbox_norm": [ymin,xmin,ymax,xmax] for zones, tables, or clauses. ALWAYS include a concise "note" explaining what is marked.

Return JSON:
{
  "findings": [
    {
      "agent_id": "karthik | ananya | sana | sharon | simran | riya",
      "domain": "geo_hazard | connectivity_zoning | vaastu | room_usability | tower_floor_plate | noc_clearance | land_title | approvals_permits | engineering_safety | master_plan | amenities_common | elevation_structure | finance_ats | promoter_financials | project_specs | buyer_advisory",
      "fact_key": "category.specific_slug",
      "question_intents": "pipe|separated|buyer|search|terms",
      "verdict": "GOOD | WATCH | RISK | INFO | MISSING",
      "severity": 1 | 2 | 3,
      "confidence": 0.0,
      "structured_data": {},
      "hud_headline": "string <= 60 chars",
      "spoken_answer": "1-3 concise sentences quoting exact numbers, dates, clauses, or authorities",
      "buyer_verify_q": "actionable verification question (empty if GOOD or pure factual record)",
      "proof_worth_showing": boolean,
      "source_page": 1,
      "bbox_norm": [ymin, xmin, ymax, xmax],
      "highlight_annotations": [{"shape": "circle | rect | line", "bbox_norm": [ymin, xmin, ymax, xmax], "center": [y, x], "radius": 60, "points": [[y, x], [y, x]], "label": "short label", "note": "brief explanation of what is marked"}],
      "proof_excerpt": "exact verbatim text snippet from the page",
      "proof_caption": "clear customer-facing caption"
    }
  ]
}`;
}

const DEEP_SYNTHESIS_SYSTEM_PROMPT = `You are Riya, Gruha's Chief Buyer-Advisory & Cross-Document Reconciliation Analyst.
You are given a structured digest of facts already extracted across ALL documents, drawings, floor plans, project images, and API metadata for ONE real estate project.
Emit 5 to 12 HIGH-VALUE cross-document consistency & buyer-advisory findings that NO single document alone reveals:
- Building height / floors / tower count / total units consistency across API, RERA, Plan Sanction, Fire NOC, AAI/HAL NOC, and Elevation drawings.
- Possession / RERA expiry timeline mismatches across API, RERA Certificate, ATS, and Brochure.
- Open space / FSI / ground coverage / STP KLD / parking counts consistency across API, Master Plan, EC/KSPCB, Basement plans, and Brochure.
- Brochure marketing promises vs legal specs/ATS/certified amenities gaps.
- Affidavit-in-lieu traps or missing/broken/0-byte critical annexures.
- Promoter financial risk vs construction stage / estimated balance cost to complete.
- Key overall buyer due-diligence checklist / top red flags & top genuine strengths.

Do NOT repeat individual facts verbatim; ONLY synthesize comparisons, contradictions, confirmations, and executive buyer takeaways.

Return JSON:
{
  "findings": [
    {
      "fact_key": "synthesis.specific_slug",
      "domain": "buyer_advisory",
      "question_intents": "pipe|separated|keywords",
      "verdict": "GOOD | WATCH | RISK | INFO | MISSING",
      "severity": 1 | 2 | 3,
      "confidence": 0.0,
      "structured_data": {},
      "hud_headline": "string <= 60 chars",
      "spoken_answer": "2-3 grounded sentences citing the exact documents/values compared",
      "buyer_verify_q": "actionable question for developer/lawyer"
    }
  ]
}`;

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
      "highlight_annotations": [{"shape": "circle | rect | line", "bbox_norm": [ymin, xmin, ymax, xmax], "center": [y, x], "radius": 60, "points": [[y, x], [y, x]], "label": "short label", "note": "brief explanation of what is circled or traced"}],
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
      "highlight_annotations": [{"shape": "circle | rect | line", "bbox_norm": [ymin, xmin, ymax, xmax], "center": [y, x], "radius": 60, "points": [[y, x], [y, x]], "label": "short label", "note": "brief explanation (use 'circle' for STP/gates/spots, 'line'+points for pathways/driveways!)"}],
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
      "highlight_annotations": [{"shape": "circle | rect | line", "bbox_norm": [ymin, xmin, ymax, xmax], "center": [y, x], "radius": 60, "points": [[y, x], [y, x]], "label": "short label", "note": "brief explanation of what is circled or traced"}],
      "proof_excerpt": "exact verbatim text snippet from the page",
      "proof_caption": "clear customer-facing caption explaining what the cropped document proof shows"
    }
  ]
}`;

function selectFloorPlansForProject({ detail, projectId, rootOrigin, goodByProject, badImageIds, maxPlans = 3, deep = false }) {
  const goodSet = goodByProject.get(projectId) || new Set();
  const candidates = [];
  const seenImageIds = new Set();

  const addCandidate = ({ imageId, label, rawUrl, mimeType, unitMeta = null, basePriority = 0, ignoreBadList = false }) => {
    if (!imageId || !rawUrl || seenImageIds.has(imageId)) return;
    if (!ignoreBadList && badImageIds.has(imageId)) return;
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
      ignoreBadList: deep,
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
      ignoreBadList: deep,
    });
  }

  candidates.sort((a, b) => b.priority - a.priority);
  return candidates.slice(0, Math.max(0, maxPlans));
}

function selectProjectVisualAssetsForDeep({ detail, rootOrigin, maxImages = 60, plansOnly = false }) {
  const p = detail?.project || {};
  const assets = [];
  const seenIds = new Set();

  const tryBuildUrl = (raw) => {
    if (!raw) return null;
    try {
      const u = new URL(raw, rootOrigin);
      return u.origin === rootOrigin && u.pathname === '/api/public/images' ? u : null;
    } catch {
      return null;
    }
  };

  const pushAsset = ({ id, imageType, label, rawUrl, mimeType = 'image/png', priority = 10, solo = false }) => {
    if (!id || seenIds.has(id)) return;
    const normMime = String(mimeType || 'image/png').split(';')[0].trim().toLowerCase();
    if (!IMAGE_MIME_TYPES.has(normMime)) return;
    const u = tryBuildUrl(rawUrl);
    if (!u) return;
    seenIds.add(id);
    assets.push({ id, imageType, label, mimeType: normMime, sourceUrl: u, priority, solo });
  };

  pushAsset({
    id: p.master_plan_image_id,
    imageType: 'master_plan',
    label: 'Project Master Plan',
    rawUrl: p.master_plan_image_signed_url ?? p.master_plan_image_url,
    priority: 100,
    solo: true,
  });
  pushAsset({
    id: p.master_plan_3d_render_id,
    imageType: 'master_plan_3d_render',
    label: 'Master Plan 3D Render',
    rawUrl: p.master_plan_3d_render_signed_url ?? p.master_plan_3d_render_url,
    priority: 92,
    solo: true,
  });
  if (!plansOnly) {
    pushAsset({
      id: p.satellite_image_latest_id,
      imageType: 'satellite_image',
      label: 'Latest Satellite Image',
      rawUrl: p.satellite_image_latest_signed_url ?? p.satellite_image_latest_url,
      priority: 90,
      solo: true,
    });
  }

  for (const img of p.project_images ?? detail?.project_images ?? []) {
    if (!img) continue;
    const imgType = String(img.image_type || 'other').toLowerCase();
    if (imgType === 'brochure' || imgType === 'rera_certificate') continue;
    const id = img.project_image_id ?? img.document_id;
    const isMaster = /master_plan/i.test(imgType);
    const isFloor = /floor_plan/i.test(imgType);
    if (plansOnly && !isMaster && !isFloor) continue;
    const isElev = /elevation/i.test(imgType);
    const isSat = /satellite/i.test(imgType);
    const isExt = /exterior/i.test(imgType);
    const isAmenity = /amenity/i.test(imgType);
    pushAsset({
      id,
      imageType: imgType,
      label: img.caption || img.title || `${imgType.replaceAll('_', ' ')} (${String(id || '').slice(0, 8)})`,
      rawUrl: img.signed_url ?? img.presigned_url ?? img.signedUrl,
      mimeType: img.content_type || 'image/jpeg',
      priority: isMaster ? 99 : isFloor ? 94 : isElev ? 85 : isSat ? 88 : isExt ? 60 : isAmenity ? 50 : 30,
      solo: isMaster || isFloor || isElev || isSat,
    });
  }

  assets.sort((a, b) => b.priority - a.priority);
  return assets.slice(0, Math.max(0, maxImages));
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
    const rule = classifiedReraIndex.get(f.documentId);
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

function selectReraDocumentsForDeepInspection({ reraFiles, classifiedReraIndex, maxDocs = 8, deep = false, plansOnly = false }) {
  const enriched = [];
  const skipped = [];
  const presentDocTypes = new Set();
  const skipSet = deep || plansOnly ? DEEP_SKIP_RERA_DOC_TYPES : SKIP_RERA_DOC_TYPES;
  const metaMap = deep || plansOnly ? DEEP_RERA_DOC_META : RERA_DOC_PRIORITY;

  for (const file of reraFiles) {
    const classified = classifiedReraIndex.get(file.documentId);
    const cleanLabel = file.documentLabel.replace(/^RERA\s*:\s*/i, '').trim();
    if (!classified) {
      skipped.push({ ...file, cleanLabel, documentType: 'Unclassified', categoryGroup: 'Other / Uncategorized', skipReason: 'Not classified by Gemini Decisions API' });
      continue;
    }
    const documentType = classified.documentType || 'Other Document';
    const categoryGroup = classified.categoryGroup || 'Other Document';
    presentDocTypes.add(documentType);

    if (skipSet.has(documentType)) {
      skipped.push({ ...file, cleanLabel, documentType, categoryGroup, skipReason: documentType });
      continue;
    }
    if (file.fileSizeBytes !== null && file.fileSizeBytes < 256) {
      skipped.push({ ...file, cleanLabel, documentType, categoryGroup, skipReason: 'Empty / tiny file (<256 B)' });
      continue;
    }
    if (file.contentType !== 'application/pdf' && !IMAGE_MIME_TYPES.has(file.contentType)) {
      skipped.push({ ...file, cleanLabel, documentType, categoryGroup, skipReason: `Unsupported mime: ${file.contentType}` });
      continue;
    }

    if (plansOnly) {
      if (documentType === 'Project Brochure') {
        skipped.push({ ...file, cleanLabel, documentType, categoryGroup, skipReason: 'Brochure skipped in plans_only mode' });
        continue;
      }
      if (!PLAN_ONLY_DOC_TYPES.has(documentType)) {
        skipped.push({ ...file, cleanLabel, documentType, categoryGroup, skipReason: 'Not a master/floor plan (Decisions API)' });
        continue;
      }
      const isMaster = documentType === 'Master Plan';
      const meta = metaMap.get(documentType) || (isMaster
        ? { priority: 90, agentId: 'sharon', domain: 'master_plan', profile: 'drawing', isDrawing: true, keywords: ['master plan', 'site plan', 'setback', 'pathway', 'entry', 'stp'] }
        : { priority: 85, agentId: 'ananya', domain: documentType === 'Individual Floor Plan' ? 'room_usability' : 'tower_floor_plate', profile: 'drawing', isDrawing: true, keywords: ['floor plan', 'basement', 'lift', 'stair', 'corridor', 'parking', 'bedroom'] });
      enriched.push({
        ...file,
        cleanLabel,
        documentType,
        categoryGroup,
        priority: meta.priority + (isMaster ? 10 : 5),
        defaultAgentId: meta.agentId,
        defaultDomain: meta.domain,
        promptProfile: 'drawing',
        isDrawing: true,
        keywords: meta.keywords || [],
      });
      continue;
    }

    const meta = metaMap.get(documentType);
    if (!meta) {
      skipped.push({ ...file, cleanLabel, documentType, categoryGroup, skipReason: 'Unprioritized in standard mode' });
      continue;
    }

    enriched.push({
      ...file,
      cleanLabel,
      documentType,
      categoryGroup,
      priority: meta.priority,
      defaultAgentId: meta.agentId,
      defaultDomain: meta.domain,
      promptProfile: meta.profile || 'generic',
      isDrawing: Boolean(meta.isDrawing || DRAWING_DOC_TYPES.has(documentType)),
      keywords: meta.keywords || [],
    });
  }

  enriched.sort((a, b) => b.priority - a.priority);

  if (deep || plansOnly) {
    return {
      selected: enriched.slice(0, Math.max(0, maxDocs)),
      skipped,
      presentDocTypes,
    };
  }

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
  return { selected, skipped, presentDocTypes, totalReraFiles: reraFiles.length };
}

function buildMissingCriticalNocRows({ projectId, projectName, tier, presentDocTypes, reraFiles }) {
  if (reraFiles.length === 0) return [];
  const rows = [];

  const hasWaterDoc = presentDocTypes.has('Water & Sewage NOC (BWSSB)');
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

  const hasPowerDoc = presentDocTypes.has('Electricity NOC (BESCOM)');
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

function buildReraInventoryAndSkippedRows({ projectId, projectName, tier, reraFiles, classifiedReraIndex = new Map(), skipped = [] }) {
  if (!Array.isArray(reraFiles) || reraFiles.length === 0) return [];
  const rows = [];
  const byGroup = {};
  for (const f of reraFiles) {
    const cls = classifiedReraIndex.get(f.documentId);
    const grp = cls?.categoryGroup || 'Unclassified';
    byGroup[grp] = (byGroup[grp] || 0) + 1;
  }

  rows.push(
    normalizeFactRow({
      project_id: projectId,
      project_name: projectName,
      tier,
      entity_type: 'project',
      entity_id: 'rera_inventory',
      entity_label: 'RERA Filing Completeness Inventory',
      agent_id: 'riya',
      domain: 'buyer_advisory',
      fact_key: 'rera.document_inventory',
      question_intents: 'rera documents|filing completeness|uploaded docs|missing annexures|document count',
      verdict: 'INFO',
      severity: 1,
      confidence: 0.99,
      structured_json: {
        total_rera_files: reraFiles.length,
        skipped_or_empty_count: skipped.length,
        by_category_group: byGroup,
      },
      hud_headline: `${reraFiles.length} RERA files (${skipped.length} empty/N/A)`.slice(0, 64),
      spoken_answer: `${projectName} has ${reraFiles.length} uploaded RERA files (${reraFiles.length - skipped.length} selected for deep inspection, ${skipped.length} empty/placeholder/unsupported). Categories: ${Object.entries(byGroup).map(([k, v]) => `${k}: ${v}`).join('; ')}.`,
      buyer_verify_q: skipped.length > 0
        ? 'Confirm whether any empty or N/A RERA annexures (e.g., BMRCL, CRZ, Lift, Urban Arts) are genuinely not applicable to this site.'
        : '',
      proof_worth_showing: false,
      source_type: 'api_record',
      source_doc_id: projectId,
    }),
  );

  for (const doc of skipped) {
    const isBroken = doc.documentType === BROKEN_FILE_LABEL || /empty|tiny/i.test(doc.skipReason || '');
    const verdict = isBroken ? 'MISSING' : 'INFO';
    rows.push(
      normalizeFactRow({
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'document',
        entity_id: doc.documentId || makeFactId(projectId, 'skipped_doc', doc.cleanLabel),
        entity_label: doc.cleanLabel,
        agent_id: 'riya',
        domain: 'buyer_advisory',
        fact_key: isBroken ? 'rera.annexure_empty_or_broken' : 'rera.annexure_not_applicable',
        question_intents: `missing document|annexure|${doc.cleanLabel.toLowerCase()}|${doc.documentType.toLowerCase()}`,
        verdict,
        severity: 1,
        confidence: 0.98,
        structured_json: {
          document_type: doc.documentType,
          category_group: doc.categoryGroup,
          file_size_bytes: doc.fileSizeBytes ?? null,
          content_type: doc.contentType || null,
          skip_reason: doc.skipReason || '',
        },
        hud_headline: `${isBroken ? 'Empty/broken file' : 'N/A placeholder'}: ${doc.cleanLabel}`.slice(0, 64),
        spoken_answer: isBroken
          ? `${doc.cleanLabel} is uploaded in RERA as a broken/empty file (${doc.fileSizeBytes ?? 0} B, ${doc.contentType || 'unknown'}). Verify whether this statutory annexure is required or genuinely not applicable.`
          : `${doc.cleanLabel} is marked "${doc.skipReason}" in the RERA filing (${doc.documentType}).`,
        buyer_verify_q: isBroken
          ? `Ask the promoter whether ${doc.cleanLabel} applies to ${projectName}, and request the valid document if applicable.`
          : '',
        proof_worth_showing: false,
        source_type: 'api_record',
        source_doc_id: doc.documentId || projectId,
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
  decisionClient = null,
  reraClassifier = classifyReraDocument,
  imageClassifier = analyzeProjectImage,
  fetchImpl = fetch,
  geminiCaller = null,
  geoAnalyzer = analyzeProjectGeoHazards,
  reportsDir = path.resolve(process.cwd(), 'reports'),
  requestDelayMs = 200,
  cookie,
  s3Config = undefined,
  intelModel = DEFAULT_INTEL_MODEL,
  verbose = true,
} = {}) {
  const root = new URL(origin);
  const jobs = new Map();
  const activeS3Config = s3Config === undefined ? getS3ConfigFromEnv() : s3Config;
  const callGeminiJson = geminiCaller || createGeminiJsonCaller({ client, model: intelModel });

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

  async function fetchProjectDetailFull(projectId, activeCookie, { unitLimit = 100 } = {}) {
    const url = new URL(`/api/public/projects/${encodeURIComponent(projectId)}`, root);
    url.searchParams.set('unit_limit', String(unitLimit));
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

  async function downloadProtectedAsset(
    { sourceUrl, s3StorageId = '', mimeType, projectId, assetId, label = '', refreshType = 'project' },
    activeCookie,
    allowRefresh = true,
  ) {
    if (s3StorageId && activeS3Config) {
      return fetchS3Object(s3StorageId, activeS3Config, {
        maxBytes: MAX_S3_DOWNLOAD_BYTES,
        fetchImpl,
        fallbackMime: mimeType,
        label: label || assetId || s3StorageId,
      });
    }
    if (!sourceUrl) {
      throw makeHttpError(`No downloadable source URL or S3 key for ${label || assetId}`, 404);
    }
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
      if (Number(res.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) throw makeHttpError('Asset exceeds 40 MiB download limit', 413);
      let bytes;
      try {
        bytes = Buffer.from(await res.arrayBuffer());
      } catch {
        throw makeHttpError('Asset download body interrupted', 503);
      }
      if (bytes.length > MAX_DOWNLOAD_BYTES) throw makeHttpError('Asset exceeds 40 MiB download limit', 413);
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
          { project_image_id: detail?.project?.master_plan_3d_render_id, signed_url: detail?.project?.master_plan_3d_render_signed_url },
          { project_image_id: detail?.project?.satellite_image_latest_id, signed_url: detail?.project?.satellite_image_latest_signed_url },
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
    mode = 'standard',
    maxPlansPerProject,
    maxDocsPerProject,
    maxPagesPerDoc = null,
    maxProjectImages = 60,
    activeCookie,
    floorPlanQualityIndex,
    classifiedReraIndex,
    dbExportProject = null,
    resumeState = null,
    onTokenUsage = () => {},
    onWarning = () => {},
    onRowsBatch = null,
    onProgress = () => {},
    isCancelled = () => false,
  }) {
    const plansOnly = mode === 'plans_only';
    const deep = mode === 'deep' || plansOnly;
    const projectId = project.projectId || project.id;
    let detail = { project: { project_id: projectId, marketing_name: project.projectName || projectId, tier: project.tier || '' }, unit_types: [] };
    try {
      const fetched = await fetchProjectDetailFull(projectId, activeCookie, { unitLimit: deep ? 200 : 100 });
      detail = fetched.detail;
    } catch (err) {
      const needsDetail = domainsSet.has('site') || domainsSet.has('geo') || domainsSet.has('floor_plan');
      if (!dbExportProject || needsDetail) throw err;
      onWarning(`Project detail API unavailable for ${project.projectName || projectId} (continuing DB/S3 noc_legal only): ${err.message}`);
    }
    const p = detail?.project || {};
    const projectName = p.marketing_name || p.project_name || dbExportProject?.projectName || project.projectName || project.name || projectId;
    const tier = String(p.tier || detail?.meta?.tier || dbExportProject?.tier || project.tier || '').toLowerCase();

    const projectRows = [];
    const usedFactIds = new Set();
    const seenContentKeys = new Set();
    if (resumeState?.existingProjectRows?.length) {
      for (const r of resumeState.existingProjectRows) {
        usedFactIds.add(r.fact_id);
        projectRows.push(r);
        seenContentKeys.add(`${r.entity_id}::${r.source_page || ''}::${r.fact_key}::${r.hud_headline.toLowerCase()}`);
      }
    }

    const emitRows = async (rows, tokenMeta = null) => {
      if (!Array.isArray(rows) || rows.length === 0) return;
      const accepted = [];
      for (const rawRow of rows) {
        const normalized = normalizeFactRow(rawRow);
        if (deep) {
          const contentKey = `${normalized.entity_id}::${normalized.source_page || ''}::${normalized.fact_key}::${normalized.hud_headline.toLowerCase()}`;
          if (seenContentKeys.has(contentKey)) continue;
          seenContentKeys.add(contentKey);
        }
        accepted.push(normalized);
      }
      const attributed = tokenMeta ? allocateTokenMetaToRows(accepted, tokenMeta, intelModel) : accepted;
      for (const row of attributed) projectRows.push(row);
      if (attributed.length > 0 && onRowsBatch) {
        await onRowsBatch(attributed);
      }
    };

    let docsCompleted = 0;
    let docsTotal = 0;
    let pagesCompleted = 0;
    let pagesTotal = 0;
    const reportProgress = (currentStep) => {
      onProgress({ docsCompleted, docsTotal, pagesCompleted, pagesTotal, currentStep });
    };

    let reraBundle = { files: [] };
    if (domainsSet.has('noc_legal') || domainsSet.has('site') || (plansOnly && domainsSet.has('floor_plan'))) {
      if (dbExportProject && Array.isArray(dbExportProject.files)) {
        reraBundle = { files: dbExportProject.files };
      } else {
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
    }

    const doneSections = resumeState?.completedSections || new Set();
    const doneDocIds = resumeState?.completedDocIds || new Set();
    const failedDocLabels = resumeState?.failedDocLabels || new Set();

    // Always classify RERA documents via Gemini Decisions API (no filename-rule fallback).
    const shouldInspectReraDocs = domainsSet.has('noc_legal') || (plansOnly && (domainsSet.has('site') || domainsSet.has('floor_plan')));
    const projectClassifiedIndex = new Map(classifiedReraIndex);
    const downloadedDocCache = new Map();
    let cachedDocBytesTotal = 0;
    const MAX_CACHED_DOC_BYTES = 180 * 1024 * 1024;
    if (reraBundle.files.length > 0 && (shouldInspectReraDocs || (domainsSet.has('site') && !deep))) {
      const filesToClassify = reraBundle.files.filter((file) => {
        const cleanLabel = file.documentLabel.replace(/^RERA\s*:\s*/i, '').trim();
        if (doneDocIds.has(file.documentId) && !failedDocLabels.has(cleanLabel)) return false;
        if (projectClassifiedIndex.has(file.documentId)) return false;
        if (file.fileSizeBytes !== null && file.fileSizeBytes < 256) {
          projectClassifiedIndex.set(file.documentId, { categoryGroup: BROKEN_FILE_LABEL, documentType: BROKEN_FILE_LABEL, classificationMethod: 'metadata_empty' });
          return false;
        }
        if (file.contentType !== 'application/pdf' && !IMAGE_MIME_TYPES.has(file.contentType)) {
          return false;
        }
        return true;
      });
      if (filesToClassify.length > 0) {
        if (!decisionClient && reraClassifier === classifyReraDocument) {
          throw makeHttpError('GEMINI_API_KEY is required to classify documents with Gemini Decisions API (filename fallback has been removed)', 503);
        }
        for (let idx = 0; idx < filesToClassify.length; idx++) {
          if (isCancelled()) break;
          const file = filesToClassify[idx];
          const cleanLabel = file.documentLabel.replace(/^RERA\s*:\s*/i, '').trim();
          reportProgress(`Classifying doc via Gemini Decisions (${idx + 1}/${filesToClassify.length}): ${cleanLabel}`);
          try {
            const downloaded = await downloadProtectedAsset(
              {
                sourceUrl: file.sourceUrl,
                s3StorageId: file.s3StorageId || '',
                mimeType: file.contentType,
                projectId,
                assetId: file.documentId,
                label: cleanLabel,
                refreshType: 'rera',
              },
              activeCookie,
            );
            if (!downloaded?.bytes || downloaded.bytes.length === 0 || downloaded.mimeType === 'text/html') {
              projectClassifiedIndex.set(file.documentId, { categoryGroup: BROKEN_FILE_LABEL, documentType: BROKEN_FILE_LABEL, classificationMethod: 'metadata_empty' });
              continue;
            }
            let textExcerpt = '';
            let imagePayload = null;
            let sourceKind = 'metadata';
            if (downloaded.mimeType === 'application/pdf') {
              const rendered = renderPdfFirstPageFromBuffer(downloaded.bytes, { scale: 1.2, maxBytes: 4 * 1024 * 1024, maxTextChars: 1500 });
              if (rendered.encrypted || rendered.pageCount === 0) {
                projectClassifiedIndex.set(file.documentId, { categoryGroup: BROKEN_FILE_LABEL, documentType: BROKEN_FILE_LABEL, classificationMethod: 'metadata_unreadable' });
                continue;
              }
              textExcerpt = rendered.textExcerpt || '';
              if (rendered.image?.bytes) {
                imagePayload = { data: rendered.image.bytes.toString('base64'), mimeType: rendered.image.mimeType };
                sourceKind = 'pdf_page1';
              }
            } else if (IMAGE_MIME_TYPES.has(downloaded.mimeType)) {
              const norm = normalizeImageForAnalysis(downloaded.bytes, downloaded.mimeType);
              imagePayload = { data: norm.bytes.toString('base64'), mimeType: norm.mimeType };
              sourceKind = 'image';
            }

            const decRes = await withRetries(() => reraClassifier(decisionClient, {
              projectName,
              documentLabel: file.documentLabel,
              contentType: downloaded.mimeType,
              textExcerpt,
              image: imagePayload,
            }));
            const decIn = Number(decRes?.usage?.total_input_tokens) || 0;
            const decOut = Number(decRes?.usage?.total_output_tokens) || 0;
            onTokenUsage(decIn, decOut, {
              role: 'decisions',
              model: DECISIONS_MODEL,
              totalTokens: decIn + decOut,
              projectId,
            });
            const documentType = decRes?.documentType || decRes?.category || 'Other Document';
            const categoryGroup = decRes?.categoryGroup || 'Other Document';
            projectClassifiedIndex.set(file.documentId, {
              categoryGroup,
              documentType,
              confidence: Number(decRes?.confidence ?? 0),
              classificationMethod: `gemini_${sourceKind}`,
            });

            const worthKeepingBytes = (!plansOnly || PLAN_ONLY_DOC_TYPES.has(documentType)) && documentType !== 'Project Brochure';
            if (worthKeepingBytes && cachedDocBytesTotal + downloaded.bytes.length <= MAX_CACHED_DOC_BYTES) {
              downloadedDocCache.set(file.documentId, downloaded);
              cachedDocBytesTotal += downloaded.bytes.length;
            }
            if (requestDelayMs > 0) await new Promise((r) => setTimeout(r, requestDelayMs));
          } catch (err) {
            if (isFatalBillingOrAuthError(err)) throw err;
            onWarning(`Decisions classification failed (${projectName} / ${cleanLabel}): ${err.message}`);
          }
        }
      }
    }

    // DOMAIN 1: Site Metrics, Master Plan, Elevations, Satellite & Amenities (`site`)
    if (domainsSet.has('site')) {
      if (!doneSections.has('site_meta')) {
        reportProgress('Extracting site metrics & project metadata');
        await emitRows(extractDeterministicSiteInsights({ projectId, projectName, tier, detail }));
      }

      if (deep && !doneSections.has('site_images')) {
        const visualAssets = selectProjectVisualAssetsForDeep({
          detail,
          rootOrigin: root.origin,
          maxImages: maxProjectImages,
          plansOnly,
        });
        const soloAssets = visualAssets.filter((a) => a.solo);
        const batchAssets = visualAssets.filter((a) => !a.solo);
        const imageGroups = [];
        for (const a of soloAssets) imageGroups.push([a]);
        for (let i = 0; i < batchAssets.length; i += 5) imageGroups.push(batchAssets.slice(i, i + 5));

        docsTotal += imageGroups.length;
        for (const group of imageGroups) {
          if (isCancelled()) break;
          const groupLabel = group.length === 1 ? group[0].label : `${group.length} project images (${group[0].imageType})`;
          reportProgress(`Inspecting image: ${groupLabel}`);
          try {
            const loadedItems = [];
            for (const asset of group) {
              try {
                const downloaded = await downloadProtectedAsset(
                  { sourceUrl: asset.sourceUrl, mimeType: asset.mimeType, projectId, assetId: asset.id, refreshType: 'project' },
                  activeCookie,
                );
                const norm = normalizeImageForAnalysis(downloaded.bytes, downloaded.mimeType, {
                  maxBytes: group.length === 1 ? 4 * 1024 * 1024 : 1.5 * 1024 * 1024,
                  maxDimension: group.length === 1 ? 2048 : 1280,
                });
                loadedItems.push({ asset, downloaded, norm });
              } catch (err) {
                onWarning(`Project image download failed (${projectName} / ${asset.label}): ${err.message}`);
              }
            }
            if (loadedItems.length === 0) { docsCompleted++; continue; }

            const parts = [
              `Project: ${projectName} (${p.total_units || '?'} units, ${p.total_towers || '?'} towers, ${p.total_floors_max || '?'} max floors, ${p.open_space_pct || '?'}% open space).`,
            ];
            loadedItems.forEach((item, idx) => {
              parts.push(`Attached Visual image_index=${idx + 1} | type=${item.asset.imageType} | label=${item.asset.label}`);
              parts.push({ bytes: item.norm.bytes, mimeType: item.norm.mimeType });
            });

            const aiRes = await callGeminiJson({ systemInstruction: DEEP_PROJECT_IMAGE_SYSTEM_PROMPT, parts });
            onTokenUsage(aiRes.inputTokens, aiRes.outputTokens, aiRes);

            const findings = Array.isArray(aiRes.data?.findings) ? aiRes.data.findings.slice(0, 14) : [];
            const batchRows = [];
            for (const f of findings) {
              const imgIdx = Math.max(0, Math.min(loadedItems.length - 1, (Math.round(Number(f.image_index)) || 1) - 1));
              const target = loadedItems[imgIdx];
              const factKey = normalizeFactKey(f.fact_key || `site.${target.asset.imageType}`);
              const factId = allocateFactId({ projectId, entityId: target.asset.id, factKey, sourcePage: 1, usedFactIds, deep: true });
              const parsedBbox = parseNormalizedBbox(f.bbox_norm);
              let savedProof = null;
              let proofMeta = { caption: '', jsonMeta: {} };
              const resolvedAgentId = f.agent_id || (target.asset.imageType === 'satellite_image' ? 'karthik' : 'sharon');
              const resolvedDomain = f.domain || (target.asset.imageType === 'satellite_image' ? 'connectivity_zoning' : /elevation/.test(target.asset.imageType) ? 'elevation_structure' : /amenity/.test(target.asset.imageType) ? 'amenities_common' : 'master_plan');
              if (f.proof_worth_showing && parsedBbox) {
                const cropped = cropProofFromDocument({
                  bytes: target.downloaded.bytes,
                  mimeType: target.downloaded.mimeType,
                  pageNumber: 1,
                  bboxNorm: parsedBbox,
                  proofExcerpt: f.proof_excerpt || '',
                  sourceLabel: `${projectName} · ${target.asset.label}`,
                  agentId: resolvedAgentId,
                  domain: resolvedDomain,
                  factKey,
                  hudHeadline: f.hud_headline || '',
                  verdict: f.verdict || 'INFO',
                  annotations: f.highlight_annotations || [],
                });
                if (cropped) {
                  savedProof = await saveProofCrop({ outputDir: reportsDir, projectId, factId, cropResult: cropped });
                  proofMeta = buildProofMeta(cropped, f.proof_caption || `${target.asset.label} proof`);
                }
              }
              batchRows.push({
                fact_id: factId,
                project_id: projectId,
                project_name: projectName,
                tier,
                entity_type: 'project_image',
                entity_id: target.asset.id,
                entity_label: target.asset.label,
                agent_id: resolvedAgentId,
                domain: resolvedDomain,
                fact_key: factKey,
                question_intents: f.question_intents || `${target.asset.imageType}|site|amenities|master plan|layout`,
                verdict: f.verdict || 'INFO',
                severity: f.severity,
                confidence: f.confidence ?? (target.asset.solo ? 0.82 : 0.72),
                structured_json: {
                  extraction_mode: 'deep',
                  image_type: target.asset.imageType,
                  ...proofMeta.jsonMeta,
                  ...(f.structured_data || {}),
                },
                hud_headline: f.hud_headline,
                spoken_answer: f.spoken_answer,
                buyer_verify_q: f.buyer_verify_q || '',
                proof_worth_showing: Boolean(savedProof),
                source_type: target.asset.imageType,
                source_doc_id: target.asset.id,
                source_page: 1,
                crop_bbox_norm: savedProof ? parsedBbox : '',
                proof_excerpt: f.proof_excerpt || '',
                proof_caption: savedProof ? proofMeta.caption : '',
                proof_image_ref: savedProof?.relPath || '',
              });
            }
            await emitRows(batchRows, aiRes);
            if (requestDelayMs > 0) await new Promise((r) => setTimeout(r, requestDelayMs));
          } catch (err) {
            if (isFatalBillingOrAuthError(err)) throw err;
            onWarning(`Project image inspection failed (${projectName} / ${groupLabel}): ${err.message}`);
          }
          docsCompleted++;
        }
      }

      if (!deep || !domainsSet.has('noc_legal')) {
        const masterAsset = findMasterPlanAsset({
          detail,
          reraFiles: reraBundle.files,
          classifiedReraIndex: projectClassifiedIndex,
          rootOrigin: root.origin,
        });
        const alreadyInspected = deep && projectRows.some((r) => r.source_doc_id === masterAsset?.id);

        if (masterAsset && !alreadyInspected) {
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
              onTokenUsage(aiRes.inputTokens, aiRes.outputTokens, aiRes);

              const findings = Array.isArray(aiRes.data?.findings) ? aiRes.data.findings.slice(0, deep ? 12 : 2) : [];
              const batchRows = [];
              for (const f of findings) {
                const factKey = normalizeFactKey(f.fact_key || 'site.master_plan_layout');
                const factId = allocateFactId({ projectId, entityId: masterAsset.id, factKey, sourcePage: 1, usedFactIds, deep });
                let savedProof = null;
                let proofMeta = { caption: '', jsonMeta: {} };
                const parsedBbox = parseNormalizedBbox(f.bbox_norm);
                if (f.proof_worth_showing && parsedBbox) {
                  const cropped = cropProofFromDocument({
                    bytes: downloaded.bytes,
                    mimeType: downloaded.mimeType,
                    pageNumber: 1,
                    bboxNorm: parsedBbox,
                    proofExcerpt: f.proof_excerpt || '',
                    sourceLabel: `${projectName} · ${masterAsset.label}`,
                    agentId: 'sharon',
                    domain: 'master_plan',
                    factKey,
                    hudHeadline: f.hud_headline || '',
                    verdict: f.verdict || 'INFO',
                    annotations: f.highlight_annotations || [],
                  });
                  if (cropped) {
                    savedProof = await saveProofCrop({ outputDir: reportsDir, projectId, factId, cropResult: cropped });
                    proofMeta = buildProofMeta(cropped, f.proof_caption || `${projectName} Master Plan proof`);
                  }
                }

                batchRows.push({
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
                  structured_json: { ...proofMeta.jsonMeta, ...(f.structured_data || {}) },
                  hud_headline: f.hud_headline,
                  spoken_answer: f.spoken_answer,
                  buyer_verify_q: f.buyer_verify_q || '',
                  proof_worth_showing: Boolean(savedProof),
                  source_type: 'master_plan',
                  source_doc_id: masterAsset.id,
                  source_page: 1,
                  crop_bbox_norm: savedProof ? parsedBbox : '',
                  proof_excerpt: f.proof_excerpt || '',
                  proof_caption: savedProof ? proofMeta.caption : '',
                  proof_image_ref: savedProof?.relPath || '',
                });
              }
              await emitRows(batchRows, aiRes);
            }
          } catch (err) {
            onWarning(`Master plan vision skipped on ${projectName}: ${err.message}`);
          }
        }
      }
    }

    // DOMAIN 2: Geo-Location 500m Spatial Hazard & Buffer Scan (`geo`)
    if (domainsSet.has('geo') && !isCancelled() && !doneSections.has('geo')) {
      reportProgress('Scanning 500m OpenStreetMap surroundings');
      try {
        const geoRows = await geoAnalyzer({
          project: { id: projectId, name: projectName, tier },
          projectDetail: p,
          outputDir: reportsDir,
          fetchImpl,
        });
        await emitRows(geoRows);
      } catch (err) {
        onWarning(`Geo hazard scan failed on ${projectName}: ${err.message}`);
      }
    }

    // DOMAIN 3: Floor-Plan Vaastu & Room Usability (`floor_plan`)
    if (domainsSet.has('floor_plan') && !isCancelled() && !doneSections.has('floor_plan')) {
      if (deep) {
        await emitRows(extractDeterministicUnitTypeInsights({ projectId, projectName, tier, detail }));
      }

      if (maxPlansPerProject > 0) {
        const plans = selectFloorPlansForProject({
          detail,
          projectId,
          rootOrigin: root.origin,
          goodByProject: floorPlanQualityIndex.goodByProject,
          badImageIds: floorPlanQualityIndex.badImageIds,
          maxPlans: maxPlansPerProject,
          deep,
        });

        docsTotal += plans.length;
        for (const plan of plans) {
          if (isCancelled()) break;
          reportProgress(`Inspecting floor plan: ${plan.label}`);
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

            // Verify uncached floor-plan images via Gemini Decisions API before reasoning.
            const alreadyQualityChecked =
              floorPlanQualityIndex.goodByProject.get(projectId)?.has(plan.imageId) ||
              floorPlanQualityIndex.badImageIds.has(plan.imageId);
            if (!alreadyQualityChecked && (decisionClient || imageClassifier !== analyzeProjectImage)) {
              const decImgRes = await withRetries(() => imageClassifier(
                decisionClient,
                { data: normalizedImg.bytes.toString('base64'), mimeType: normalizedImg.mimeType },
                { projectName, imageType: 'floor_plan' },
              ));
              const decIn = Number(decImgRes?.usage?.total_input_tokens) || 0;
              const decOut = Number(decImgRes?.usage?.total_output_tokens) || 0;
              onTokenUsage(decIn, decOut, {
                role: 'decisions',
                model: DECISIONS_MODEL,
                totalTokens: decIn + decOut,
                projectId,
              });
              const isFpProb = decImgRes?.answers?.is_floor_plan?.noul;
              if (typeof isFpProb === 'number' && isFpProb < 0.5) {
                docsCompleted++;
                continue;
              }
            }

            const aiRes = await callGeminiJson({
              systemInstruction: deep ? DEEP_FLOOR_PLAN_SYSTEM_PROMPT : FLOOR_PLAN_SYSTEM_PROMPT,
              parts: [
                `Project: ${projectName}\nUnit Plan Label: ${plan.label}\nKnown Unit Metadata: ${JSON.stringify(plan.unitMeta || {})}`,
                { bytes: normalizedImg.bytes, mimeType: normalizedImg.mimeType },
              ],
            });
            onTokenUsage(aiRes.inputTokens, aiRes.outputTokens, aiRes);

            const findings = Array.isArray(aiRes.data?.findings)
              ? aiRes.data.findings.slice(0, deep ? 20 : 4)
              : [];
            const batchRows = [];
            for (const f of findings) {
              const factKey = normalizeFactKey(f.fact_key || 'room.layout_check');
              const entityId = plan.unitMeta?.unit_type_id || plan.imageId;
              const factId = allocateFactId({ projectId, entityId, factKey, sourcePage: 1, usedFactIds, deep });
              const parsedBbox = parseNormalizedBbox(f.bbox_norm);
              let savedProof = null;
              let proofMeta = { caption: '', jsonMeta: {} };
              const resolvedDomain = f.domain === 'vaastu' ? 'vaastu' : 'room_usability';

              if (f.proof_worth_showing && parsedBbox) {
                const cropped = cropProofFromDocument({
                  bytes: downloaded.bytes,
                  mimeType: downloaded.mimeType,
                  pageNumber: 1,
                  bboxNorm: parsedBbox,
                  sourceLabel: `${projectName} · ${plan.label}`,
                  agentId: 'ananya',
                  domain: resolvedDomain,
                  factKey,
                  hudHeadline: f.hud_headline || '',
                  verdict: f.verdict || 'INFO',
                  annotations: f.highlight_annotations || [],
                });
                if (cropped) {
                  savedProof = await saveProofCrop({ outputDir: reportsDir, projectId, factId, cropResult: cropped });
                  proofMeta = buildProofMeta(cropped, f.proof_caption || `${plan.label} — cropped floor plan proof`);
                }
              }

              batchRows.push({
                fact_id: factId,
                project_id: projectId,
                project_name: projectName,
                tier,
                entity_type: 'unit_plan',
                entity_id: entityId,
                entity_label: plan.label,
                agent_id: 'ananya',
                domain: resolvedDomain,
                fact_key: factKey,
                question_intents: f.question_intents || 'vaastu|washroom|kitchen|bedroom size|room dimensions|balcony|floor plan',
                verdict: f.verdict,
                severity: f.severity,
                confidence: f.confidence ?? 0.85,
                structured_json: {
                  ...(deep ? { extraction_mode: 'deep' } : {}),
                  compass_present: aiRes.data?.compass_present ?? null,
                  north_points_to: aiRes.data?.north_points_to ?? null,
                  ...proofMeta.jsonMeta,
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
                proof_caption: savedProof ? proofMeta.caption : '',
                proof_image_ref: savedProof?.relPath || '',
              });
            }
            await emitRows(batchRows, aiRes);

            if (requestDelayMs > 0) await new Promise((r) => setTimeout(r, requestDelayMs));
          } catch (err) {
            if (isFatalBillingOrAuthError(err)) throw err;
            onWarning(`Floor plan inspection failed (${projectName} / ${plan.label}): ${err.message}`);
          }
          docsCompleted++;
        }
      }
    }

    // DOMAIN 4: RERA NOCs, Approvals, Land Title, Drawings, Specs, Financials & ATS (`noc_legal`),
    // or Decisions-classified plan PDFs (`Master Plan`, `Floor Plan`, `Individual Floor Plan`) when `mode === 'plans_only'`.
    if (shouldInspectReraDocs && !isCancelled()) {
      const { selected, skipped, presentDocTypes } = selectReraDocumentsForDeepInspection({
        reraFiles: reraBundle.files,
        classifiedReraIndex: projectClassifiedIndex,
        maxDocs: maxDocsPerProject,
        deep,
        plansOnly,
      });

      if (!plansOnly) {
        await emitRows(
          buildMissingCriticalNocRows({
            projectId,
            projectName,
            tier,
            presentDocTypes,
            reraFiles: reraBundle.files,
          }),
        );
      }

      if (deep && !plansOnly) {
        await emitRows(buildReraInventoryAndSkippedRows({ projectId, projectName, tier, reraFiles: reraBundle.files, classifiedReraIndex: projectClassifiedIndex, skipped }));
      }

      docsTotal += selected.length;
      for (const doc of selected) {
        if (isCancelled()) break;
        if (doneDocIds.has(doc.documentId) && !failedDocLabels.has(doc.cleanLabel)) {
          docsCompleted++;
          continue;
        }
        reportProgress(`Inspecting RERA doc: ${doc.cleanLabel} (${doc.documentType})`);
        try {
          const cachedDownload = downloadedDocCache.get(doc.documentId);
          if (cachedDownload) downloadedDocCache.delete(doc.documentId);
          const downloaded = cachedDownload || await downloadProtectedAsset(
            {
              sourceUrl: doc.sourceUrl,
              s3StorageId: doc.s3StorageId || '',
              mimeType: doc.contentType,
              projectId,
              assetId: doc.documentId,
              label: doc.cleanLabel,
              refreshType: 'rera',
            },
            activeCookie,
          );

          if (deep && downloaded.mimeType === 'application/pdf') {
            let reader;
            try {
              reader = openPdfForDeepInspection(downloaded.bytes, { maxPages: maxPagesPerDoc, maxTextPerPage: 6000 });
              if (reader.encrypted || reader.pageCount === 0) {
                onWarning(`RERA doc unreadable (${projectName} / ${doc.cleanLabel}): ${reader.encrypted ? 'password-protected PDF' : '0 pages'}`);
                docsCompleted++;
                continue;
              }
              const totalPages = reader.pageCount;
              pagesTotal += reader.inspectedPageCount;
              const batches = planPdfPageBatches(reader.pages, {
                isDrawing: doc.isDrawing,
                drawingBatchSize: 1,
                scannedBatchSize: 2,
                textBatchSize: 4,
                textRichThreshold: 140,
              });
              const systemInstruction = buildDeepReraDocSystemPrompt(doc.promptProfile);

              for (const batch of batches) {
                if (isCancelled()) break;
                const pageRange = batch.pages.length === 1
                  ? `p.${batch.pages[0].pageNumber}`
                  : `p.${batch.pages[0].pageNumber}-${batch.pages[batch.pages.length - 1].pageNumber}`;
                reportProgress(`Reading ${doc.cleanLabel} (${pageRange}/${totalPages})`);

                try {
                  const textDigest = batch.pages
                    .filter((pg) => pg.text.length > 0)
                    .map((pg) => `[Page ${pg.pageNumber} Text (${pg.rawTextLength} chars)]:\n${pg.text}`)
                    .join('\n\n');

                  const promptParts = [
                    `Project: ${projectName} (Units: ${p.total_units || '?'}, Towers: ${p.total_towers || '?'}, Max Floors: ${p.total_floors_max || '?'}, Open Space: ${p.open_space_pct || '?'}%, Committed Possession: ${p.possession_date_committed || p.expected_possession_date || '?'})\nDocument Label: ${doc.cleanLabel}\nClassified Type: ${doc.documentType} (${doc.categoryGroup})\nTotal PDF Pages: ${totalPages}\nInspecting Pages: ${batch.pages.map((pg) => pg.pageNumber).join(', ')} (batch kind: ${batch.kind})\nDefault Specialist: ${doc.defaultAgentId} / ${doc.defaultDomain}\n\nExtracted Document Text:\n${textDigest || '(Scanned/drawing PDF — inspect attached page images closely)'}`,
                  ];

                  const renderOpts = batch.kind === 'drawing'
                    ? { scale: 1.6, maxDimension: 2200, maxImageBytes: 3.2 * 1024 * 1024, jpegQuality: 84 }
                    : batch.kind === 'scanned'
                      ? { scale: 1.35, maxDimension: 1850, maxImageBytes: 2.6 * 1024 * 1024, jpegQuality: 82 }
                      : { scale: 1.05, maxDimension: 1500, maxImageBytes: 1.8 * 1024 * 1024, jpegQuality: 78 };

                  for (const pg of batch.pages) {
                    const img = reader.renderPageImage(pg.pageNumber, renderOpts);
                    if (img?.bytes) {
                      promptParts.push(`Attached Visual Image for page_number=${pg.pageNumber}:`);
                      promptParts.push({ bytes: img.bytes, mimeType: img.mimeType });
                    }
                  }

                  const aiRes = await callGeminiJson({ systemInstruction, parts: promptParts });
                  onTokenUsage(aiRes.inputTokens, aiRes.outputTokens, aiRes);

                  const findings = Array.isArray(aiRes.data?.findings) ? aiRes.data.findings.slice(0, 16) : [];
                  const batchRows = [];
                  for (const f of findings) {
                    const defaultSlug = `${doc.documentType.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
                    const factKey = normalizeFactKey(f.fact_key || `${doc.defaultDomain}.${defaultSlug}`);
                    const rawPage = Math.round(Number(f.source_page) || batch.pages[0].pageNumber);
                    const sourcePage = Math.max(1, Math.min(totalPages, rawPage));
                    const factId = allocateFactId({ projectId, entityId: doc.documentId, factKey, sourcePage, usedFactIds, deep: true });
                    const parsedBbox = parseNormalizedBbox(f.bbox_norm);
                    let savedProof = null;
                    let resolvedBbox = parsedBbox;
                    let proofMeta = { caption: '', jsonMeta: {} };
                    const resolvedAgentId = f.agent_id || doc.defaultAgentId;
                    const resolvedDomain = f.domain || doc.defaultDomain;

                    if (f.proof_worth_showing && (parsedBbox || (f.proof_excerpt && String(f.proof_excerpt).length >= 10))) {
                      const cropped = reader.cropProof({
                        pageNumber: sourcePage,
                        bboxNorm: parsedBbox,
                        proofExcerpt: f.proof_excerpt || '',
                        sourceLabel: doc.cleanLabel,
                        totalPages,
                        agentId: resolvedAgentId,
                        domain: resolvedDomain,
                        factKey,
                        hudHeadline: f.hud_headline || '',
                        verdict: f.verdict || 'INFO',
                        annotations: f.highlight_annotations || [],
                      });
                      if (cropped) {
                        resolvedBbox = cropped.bboxNorm || parsedBbox;
                        savedProof = await saveProofCrop({ outputDir: reportsDir, projectId, factId, cropResult: cropped });
                        proofMeta = buildProofMeta(cropped, f.proof_caption || `${doc.cleanLabel} (Page ${sourcePage})`);
                      }
                    }

                    batchRows.push({
                      fact_id: factId,
                      project_id: projectId,
                      project_name: projectName,
                      tier,
                      entity_type: 'document',
                      entity_id: doc.documentId,
                      entity_label: doc.cleanLabel,
                      agent_id: resolvedAgentId,
                      domain: resolvedDomain,
                      fact_key: factKey,
                      question_intents: f.question_intents || `${doc.documentType.toLowerCase()}|${doc.categoryGroup.toLowerCase()}|rera`,
                      verdict: f.verdict,
                      severity: f.severity,
                      confidence: f.confidence ?? 0.86,
                      structured_json: {
                        extraction_mode: 'deep',
                        document_type: doc.documentType,
                        category_group: doc.categoryGroup,
                        total_pages: totalPages,
                        source_batch_pages: batch.pages.map((pg) => pg.pageNumber),
                        ...proofMeta.jsonMeta,
                        ...(f.structured_data || {}),
                      },
                      hud_headline: f.hud_headline,
                      spoken_answer: f.spoken_answer,
                      buyer_verify_q: f.buyer_verify_q || '',
                      proof_worth_showing: Boolean(savedProof),
                      source_type: doc.isDrawing ? 'rera_drawing' : 'rera_pdf',
                      source_doc_id: doc.documentId,
                      source_page: sourcePage,
                      crop_bbox_norm: savedProof ? resolvedBbox : '',
                      proof_excerpt: f.proof_excerpt || '',
                      proof_caption: savedProof ? proofMeta.caption : '',
                      proof_image_ref: savedProof?.relPath || '',
                    });
                  }
                  await emitRows(batchRows, aiRes);
                  if (requestDelayMs > 0) await new Promise((r) => setTimeout(r, requestDelayMs));
                } catch (batchErr) {
                  if (isFatalBillingOrAuthError(batchErr)) throw batchErr;
                  onWarning(`RERA page batch failed (${projectName} / ${doc.cleanLabel} ${pageRange}): ${batchErr.message}`);
                }
                pagesCompleted += batch.pages.length;
              }
            } finally {
              reader?.close();
            }
          } else {
            const promptParts = [];
            let totalPages = 1;

            if (downloaded.mimeType === 'application/pdf') {
              const inspected = extractPdfPagesForInspection(downloaded.bytes, {
                scanLimit: 24,
                maxRenderedPages: 3,
                priorityKeywords: doc.keywords || [],
              });
              if (inspected.encrypted || inspected.pageCount === 0) { docsCompleted++; continue; }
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
              docsCompleted++;
              continue;
            }

            const aiRes = await callGeminiJson({
              systemInstruction: deep ? buildDeepReraDocSystemPrompt(doc.promptProfile) : RERA_DOC_SYSTEM_PROMPT,
              parts: promptParts,
            });
            onTokenUsage(aiRes.inputTokens, aiRes.outputTokens, aiRes);

            const findings = Array.isArray(aiRes.data?.findings)
              ? aiRes.data.findings.slice(0, deep ? 14 : 2)
              : [];
            const batchRows = [];
            for (const f of findings) {
              const factKey = normalizeFactKey(f.fact_key || `noc.${doc.documentType.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`);
              const sourcePage = Math.max(1, Math.min(totalPages, Math.round(Number(f.source_page) || 1)));
              const factId = allocateFactId({ projectId, entityId: doc.documentId, factKey, sourcePage, usedFactIds, deep });
              const parsedBbox = parseNormalizedBbox(f.bbox_norm);
              let savedProof = null;
              let resolvedBbox = parsedBbox;
              let proofMeta = { caption: '', jsonMeta: {} };
              const resolvedAgentId = f.agent_id || doc.defaultAgentId;
              const resolvedDomain = f.domain || doc.defaultDomain;

              if (f.proof_worth_showing && (parsedBbox || (f.proof_excerpt && String(f.proof_excerpt).length >= 10))) {
                const cropped = cropProofFromDocument({
                  bytes: downloaded.bytes,
                  mimeType: downloaded.mimeType,
                  pageNumber: sourcePage,
                  bboxNorm: parsedBbox,
                  proofExcerpt: f.proof_excerpt || '',
                  sourceLabel: doc.cleanLabel,
                  totalPages,
                  agentId: resolvedAgentId,
                  domain: resolvedDomain,
                  factKey,
                  hudHeadline: f.hud_headline || '',
                  verdict: f.verdict || 'INFO',
                  annotations: f.highlight_annotations || [],
                });
                if (cropped) {
                  resolvedBbox = cropped.bboxNorm || parsedBbox;
                  savedProof = await saveProofCrop({ outputDir: reportsDir, projectId, factId, cropResult: cropped });
                  proofMeta = buildProofMeta(cropped, f.proof_caption || `${doc.cleanLabel} (Page ${sourcePage})`);
                }
              }

              batchRows.push({
                fact_id: factId,
                project_id: projectId,
                project_name: projectName,
                tier,
                entity_type: 'document',
                entity_id: doc.documentId,
                entity_label: doc.cleanLabel,
                agent_id: resolvedAgentId,
                domain: resolvedDomain,
                fact_key: factKey,
                question_intents: f.question_intents || `${doc.documentType.toLowerCase()}|noc|approval|rera|legal`,
                verdict: f.verdict,
                severity: f.severity,
                confidence: f.confidence ?? 0.88,
                structured_json: {
                  document_type: doc.documentType,
                  total_pages: totalPages,
                  ...proofMeta.jsonMeta,
                  ...(f.structured_data || {}),
                },
                hud_headline: f.hud_headline,
                spoken_answer: f.spoken_answer,
                buyer_verify_q: f.buyer_verify_q || '',
                proof_worth_showing: Boolean(savedProof),
                source_type: downloaded.mimeType === 'application/pdf' ? 'rera_pdf' : 'rera_image',
                source_doc_id: doc.documentId,
                source_page: sourcePage,
                crop_bbox_norm: savedProof ? resolvedBbox : '',
                proof_excerpt: f.proof_excerpt || '',
                proof_caption: savedProof ? proofMeta.caption : '',
                proof_image_ref: savedProof?.relPath || '',
              });
            }
            await emitRows(batchRows, aiRes);

            if (requestDelayMs > 0) await new Promise((r) => setTimeout(r, requestDelayMs));
          }
        } catch (err) {
          if (isFatalBillingOrAuthError(err)) throw err;
          onWarning(`RERA doc inspection failed (${projectName} / ${doc.cleanLabel}): ${err.message}`);
        }
        docsCompleted++;
      }
    }

    // FINAL DEEP PASS: Cross-Document Reconciliation Synthesis (`riya`, `buyer_advisory`)
    if (deep && !isCancelled() && projectRows.length >= 6 && (!doneSections.has('synthesis') || failedDocLabels.has('__synthesis__'))) {
      reportProgress('Synthesizing cross-document consistency checks');
      try {
        const digestLines = projectRows.slice(0, 260).map((r) =>
          `[${r.agent_id}/${r.domain}/${r.verdict}] ${r.fact_key} (${r.entity_label}${r.source_page ? ` p.${r.source_page}` : ''}): ${r.hud_headline} — ${r.spoken_answer.slice(0, 220)}`,
        );
        const aiRes = await callGeminiJson({
          systemInstruction: DEEP_SYNTHESIS_SYSTEM_PROMPT,
          parts: [
            `Project: ${projectName}\nTotal extracted facts so far: ${projectRows.length}\n\nExtracted Fact Digest:\n${digestLines.join('\n')}`,
          ],
        });
        onTokenUsage(aiRes.inputTokens, aiRes.outputTokens, aiRes);

        const synthFindings = Array.isArray(aiRes.data?.findings) ? aiRes.data.findings.slice(0, 14) : [];
        const synthRows = synthFindings.map((f) => {
          const factKey = normalizeFactKey(f.fact_key || 'synthesis.cross_doc_check');
          const factId = allocateFactId({ projectId, entityId: 'cross_doc_synthesis', factKey, usedFactIds, deep: true });
          return {
            fact_id: factId,
            project_id: projectId,
            project_name: projectName,
            tier,
            entity_type: 'project',
            entity_id: 'cross_doc_synthesis',
            entity_label: 'Cross-Document Reconciliation',
            agent_id: 'riya',
            domain: 'buyer_advisory',
            fact_key: factKey,
            question_intents: f.question_intents || 'consistency|mismatch|summary|red flags|due diligence',
            verdict: f.verdict || 'INFO',
            severity: f.severity,
            confidence: f.confidence ?? 0.85,
            structured_json: {
              extraction_mode: 'deep',
              facts_reviewed: Math.min(projectRows.length, 260),
              ...(f.structured_data || {}),
            },
            hud_headline: f.hud_headline,
            spoken_answer: f.spoken_answer,
            buyer_verify_q: f.buyer_verify_q || '',
            proof_worth_showing: false,
            source_type: 'synthesis',
            source_doc_id: projectId,
          };
        });
        await emitRows(synthRows, aiRes);
      } catch (err) {
        if (isFatalBillingOrAuthError(err)) throw err;
        onWarning(`Cross-document synthesis skipped on ${projectName}: ${err.message}`);
      }
    }

    reportProgress('Done');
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

  function emptyTokenUsage() {
    return {
      reasoning: { calls: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, byModel: {} },
      decisions: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, byModel: {} },
      totalTokens: 0,
    };
  }

  function cloneTokenUsage(usage) {
    const src = usage || emptyTokenUsage();
    const cloneBucket = (b, includeReasoning) => {
      const byModel = {};
      for (const [m, stats] of Object.entries(b?.byModel || {})) {
        byModel[m] = { ...stats };
      }
      return {
        calls: b?.calls || 0,
        inputTokens: b?.inputTokens || 0,
        outputTokens: b?.outputTokens || 0,
        ...(includeReasoning ? { reasoningTokens: b?.reasoningTokens || 0 } : {}),
        totalTokens: b?.totalTokens || 0,
        byModel,
      };
    };
    return {
      reasoning: cloneBucket(src.reasoning, true),
      decisions: cloneBucket(src.decisions, false),
      totalTokens: src.totalTokens || 0,
    };
  }

  function recordTokenUsage(job, inputTokens, outputTokens, meta = null) {
    const inp = Number(inputTokens) || 0;
    const out = Number(outputTokens) || 0;
    const thk = Number(meta?.reasoningTokens) || 0;
    const role = meta?.role === 'decisions' ? 'decisions' : 'reasoning';
    const modelName = String(meta?.model || (role === 'reasoning' ? intelModel : DECISIONS_MODEL) || 'unknown').trim();
    const explicitTotal = Number(meta?.totalTokens);
    const hasSeparateThinking = role === 'reasoning' && /^gemini/i.test(modelName);
    const tot = Number.isFinite(explicitTotal) && explicitTotal > 0
      ? explicitTotal
      : inp + out + (hasSeparateThinking ? thk : 0);

    job.totalInputTokens += inp;
    job.totalOutputTokens += out;

    if (role === 'decisions' && meta?.projectId) {
      job.decisionsByProject ??= new Map();
      const projDec = job.decisionsByProject.get(meta.projectId) || { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      projDec.calls += 1;
      projDec.inputTokens += inp;
      projDec.outputTokens += out;
      projDec.totalTokens += tot;
      job.decisionsByProject.set(meta.projectId, projDec);
    }

    job.tokenUsage ??= emptyTokenUsage();
    const bucket = job.tokenUsage[role];
    bucket.calls += 1;
    bucket.inputTokens += inp;
    bucket.outputTokens += out;
    if (role === 'reasoning') bucket.reasoningTokens += thk;
    bucket.totalTokens += tot;

    const entry = (bucket.byModel[modelName] ??= role === 'reasoning'
      ? { calls: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }
      : { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    entry.calls += 1;
    entry.inputTokens += inp;
    entry.outputTokens += out;
    if (role === 'reasoning') entry.reasoningTokens += thk;
    entry.totalTokens += tot;

    job.tokenUsage.totalTokens = job.tokenUsage.reasoning.totalTokens + job.tokenUsage.decisions.totalTokens;
  }

  function logTokenSummary(job) {
    const u = job.tokenUsage || emptyTokenUsage();
    const r = u.reasoning;
    const d = u.decisions;
    const fmtModels = (byModel) => Object.entries(byModel).map(([m, s]) => `${m}: ${s.totalTokens.toLocaleString()}`).join(', ');
    const rModels = fmtModels(r.byModel);
    const dModels = fmtModels(d.byModel);
    const cachedFiles = [job.cachedDecisionsFiles?.floorPlanCsv, job.cachedDecisionsFiles?.reraCsv].filter(Boolean);
    const dNote = dModels
      ? ` [${dModels}]`
      : cachedFiles.length
        ? ` [0 live calls — reused cached CSV: ${cachedFiles.join(', ')}]`
        : ' [0 live calls — no cached Decisions CSVs in reports/]';
    log(`Token usage breakdown (${job.status}):`);
    log(`  Reasoning models:  ${r.totalTokens.toLocaleString()} total (${r.inputTokens.toLocaleString()} in, ${r.outputTokens.toLocaleString()} out, ${r.reasoningTokens.toLocaleString()} thinking, ${r.calls} calls)${rModels ? ` [${rModels}]` : ''}`);
    log(`  Decisions models:  ${d.totalTokens.toLocaleString()} total (${d.inputTokens.toLocaleString()} in, ${d.outputTokens.toLocaleString()} out, ${d.calls} calls)${dNote}`);
    log(`  Combined total:    ${u.totalTokens.toLocaleString()} tokens`);
  }

  function snapshot(job, since) {
    const decorated = (since !== undefined ? job.results.slice(since) : job.results).map(decorateRowWithProofUrl);
    return {
      id: job.id,
      status: job.status,
      mode: job.mode,
      tiers: job.tiers,
      domains: job.domains,
      totalProjects: job.totalProjects,
      projectsCompleted: job.projectsCompleted,
      projectsResumed: job.projectsResumed,
      currentProjectName: job.currentProjectName,
      currentStep: job.currentStep,
      docsCompleted: job.docsCompleted,
      docsTotal: job.docsTotal,
      pagesCompleted: job.pagesCompleted,
      pagesTotal: job.pagesTotal,
      totalInputTokens: job.totalInputTokens,
      totalOutputTokens: job.totalOutputTokens,
      tokenUsage: cloneTokenUsage(job.tokenUsage),
      cachedDecisionsFiles: job.cachedDecisionsFiles ? { ...job.cachedDecisionsFiles } : { floorPlanCsv: null, reraCsv: null },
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

      const [floorPlanQualityIndex, classifiedReraCache] = await Promise.all([
        loadFloorPlanQualityIndex(reportsDir),
        loadClassifiedReraCache(reportsDir),
      ]);
      const classifiedReraIndex = classifiedReraCache.byDocId;
      job.cachedDecisionsFiles = {
        floorPlanCsv: floorPlanQualityIndex.sourceFileName || null,
        reraCsv: classifiedReraCache.sourceFileName || null,
      };

      const activeCookie = resolveLiveCookie(cookie);
      let dbExportMap = null;
      let projectList;
      if (job.source === 'db_s3' || job.dbExportPath) {
        const exportPath = job.dbExportPath || path.join(reportsDir, 'rera-db-export.csv');
        const dbData = await loadDbExportDocumentsByProject(exportPath, {
          listingPath: job.listingPath || path.resolve(process.cwd(), '.cache', 'gruha-listing-beta.app.gruha.ai-gold_silver_copper.json'),
          tiers: job.tiers,
          filterToListing: !(Array.isArray(job.projectIds) && job.projectIds.length > 0),
        });
        dbExportMap = dbData.byProject;
        if (Array.isArray(job.projectIds) && job.projectIds.length > 0) {
          projectList = job.projectIds.map((id) => {
            const pid = typeof id === 'string' ? id.trim() : id.projectId;
            const dbProj = dbExportMap.get(pid);
            return dbProj
              ? { projectId: pid, projectName: dbProj.projectName, tier: dbProj.tier }
              : { projectId: pid, projectName: pid, tier: '' };
          });
        } else {
          projectList = dbData.projects.slice(job.offset, job.maxProjects ? job.offset + job.maxProjects : undefined);
        }
      } else if (Array.isArray(job.projectIds) && job.projectIds.length > 0) {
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
        if (completedSet.has(pid) && !job.resumeIncomplete) {
          job.projectsCompleted++;
          continue;
        }

        const resumeState = job.resumeIncomplete && checkpoint?.exists && completedSet.has(pid)
          ? {
              existingProjectRows: checkpoint.existingRows.filter((r) => r.project_id === pid),
              completedDocIds: checkpoint.completedDocIdsByProject?.get(pid) ?? new Set(),
              failedDocLabels: checkpoint.failedDocLabelsByProject?.get(pid) ?? new Set(),
              completedSections: checkpoint.completedSectionsByProject?.get(pid) ?? new Set(),
            }
          : null;

        const isStreamingMode = job.mode === 'deep' || job.mode === 'plans_only';
        job.currentProjectName = project.projectName || pid;
        job.currentStep = job.mode === 'plans_only' ? 'Starting plans-only extraction' : job.mode === 'deep' ? 'Starting deep extraction' : 'Starting extraction';
        log(`[${job.projectsCompleted + 1}/${job.totalProjects}] Extracting ${job.mode === 'plans_only' ? 'PLANS-ONLY ' : job.mode === 'deep' ? 'DEEP ' : ''}multi-agent intelligence for ${job.currentProjectName}...`);

        let projectSavedCount = 0;
        let projectProofCount = 0;
        const persistBatch = async (rows) => {
          const uniqueBatch = [];
          for (const r of rows) {
            if (seenFacts.has(r.fact_id)) continue;
            seenFacts.add(r.fact_id);
            uniqueBatch.push(r);
            job.results.push(r);
            projectSavedCount++;
            if (r.proof_image_ref) projectProofCount++;
          }
          if (uniqueBatch.length > 0) {
            const chunk = `${uniqueBatch.map(formatIntelCsvRow).join('\r\n')}\r\n`;
            await appendFile(job.csvFullPath, chunk, 'utf8');
            await writeFile(job.summaryCsvFullPath, formatIntelSummaryCsv(job.results, { decisionsByProject: job.decisionsByProject }), 'utf8');
          }
        };

        const failureRows = [];
        const newRows = await extractSingleProjectIntel({
          project,
          domainsSet,
          mode: job.mode,
          maxPlansPerProject: job.maxPlansPerProject,
          maxDocsPerProject: job.maxDocsPerProject,
          maxPagesPerDoc: job.maxPagesPerDoc,
          maxProjectImages: job.maxProjectImages,
          activeCookie,
          floorPlanQualityIndex,
          classifiedReraIndex,
          dbExportProject: dbExportMap?.get(pid) ?? null,
          resumeState,
          isCancelled: () => job.cancelled,
          onProgress: ({ docsCompleted, docsTotal, pagesCompleted, pagesTotal, currentStep }) => {
            job.docsCompleted = docsCompleted;
            job.docsTotal = docsTotal;
            job.pagesCompleted = pagesCompleted;
            job.pagesTotal = pagesTotal;
            job.currentStep = currentStep;
          },
          onRowsBatch: isStreamingMode ? persistBatch : null,
          onWarning: (message) => {
            job.warnings.push(message);
            logError(message);
            const category = message.startsWith('Geo') ? 'geo' : message.startsWith('Floor plan') ? 'floor_plan' : message.startsWith('Master plan') || message.startsWith('Project image') ? 'site' : message.startsWith('Cross-document') ? 'buyer_advisory' : 'noc_legal';
            failureRows.push(normalizeFactRow({
              project_id: pid, project_name: job.currentProjectName, tier: project.tier,
              entity_type: 'extraction', entity_id: makeFactId(pid, 'extraction', message),
              agent_id: category === 'geo' ? 'karthik' : category === 'floor_plan' ? 'ananya' : category === 'site' ? 'sharon' : category === 'buyer_advisory' ? 'riya' : 'sana',
              domain: category, fact_key: `extraction.${category}_unavailable`, verdict: 'MISSING',
              hud_headline: `${category.replaceAll('_', ' ')} check incomplete`,
              spoken_answer: message, buyer_verify_q: 'Retry this project in a new report when the source is available.',
            }));
          },
          onTokenUsage: (tokens, outputTokens, meta) => {
            recordTokenUsage(job, tokens, outputTokens, meta);
          },
        });
        if (isStreamingMode) {
          await persistBatch(failureRows);
        } else {
          await persistBatch([...newRows, ...failureRows]);
        }
        await writeFile(job.summaryCsvFullPath, formatIntelSummaryCsv(job.results, { decisionsByProject: job.decisionsByProject }), 'utf8');

        job.projectsCompleted++;
        log(
          `    -> ${projectSavedCount} insights (${projectProofCount} cropped proofs) saved for ${job.currentProjectName}`,
        );
      }

      await writeFile(job.summaryCsvFullPath, formatIntelSummaryCsv(job.results, { decisionsByProject: job.decisionsByProject }), 'utf8');
      job.currentProjectName = null;
      job.currentStep = null;
      job.status = job.cancelled ? 'cancelled' : 'completed';
      job.finishedAt = Date.now();
      log(`Completed ${job.csvFileName}: ${job.results.length} total insights across ${job.projectsCompleted} projects.`);
      logTokenSummary(job);
    } catch (err) {
      job.status = 'failed';
      job.error = err?.message || String(err);
      job.currentStep = null;
      job.finishedAt = Date.now();
      await writeFile(job.summaryCsvFullPath, formatIntelSummaryCsv(job.results, { decisionsByProject: job.decisionsByProject }), 'utf8').catch(() => {});
      logError(`Job ${job.id} failed: ${job.error}`);
      logTokenSummary(job);
    }
  }

  return {
    reportsDir,
    listReports() {
      return listIntelReportCsvs(reportsDir);
    },

    start({
      mode = 'standard',
      source = 'api',
      dbExportPath = null,
      listingPath = null,
      resumeIncomplete = false,
      tiers = POLYGON_TIERS,
      domains = INTEL_DOMAINS,
      maxProjects = 5,
      offset = 0,
      maxPlansPerProject = undefined,
      maxDocsPerProject = undefined,
      maxPagesPerDoc = null,
      maxProjectImages = undefined,
      resumeCsv = null,
      projectIds = null,
      projectsFile = null,
    } = {}) {
      prune();
      const id = randomUUID();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const safeMode = INTEL_MODES.includes(mode) ? mode : 'standard';
      const safeSource = source === 'db_s3' ? 'db_s3' : 'api';
      const isDeep = safeMode === 'deep' || safeMode === 'plans_only';
      const modeTag = safeMode === 'plans_only' ? 'plans-only-' : safeMode === 'deep' ? 'deep-' : '';

      let csvFileName = `agent-intelligence-${modeTag}${stamp}-${id.slice(0, 8)}.csv`;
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
        mode: safeMode,
        source: safeSource,
        dbExportPath,
        listingPath,
        resumeIncomplete: Boolean(resumeIncomplete),
        tiers: Array.isArray(tiers) && tiers.length > 0 ? tiers : POLYGON_TIERS,
        domains: validDomains.length > 0 ? validDomains : INTEL_DOMAINS,
        maxProjects: maxProjects ? Math.max(1, Number(maxProjects)) : undefined,
        offset: Math.max(0, Number(offset) || 0),
        maxPlansPerProject: isDeep
          ? Math.max(0, Math.min(50, Number(maxPlansPerProject ?? 50)))
          : Math.max(0, Math.min(10, Number(maxPlansPerProject ?? 3))),
        maxDocsPerProject: isDeep
          ? Math.max(0, Math.min(200, Number(maxDocsPerProject ?? 200)))
          : Math.max(0, Math.min(25, Number(maxDocsPerProject ?? 8))),
        maxPagesPerDoc: Number.isSafeInteger(maxPagesPerDoc) && maxPagesPerDoc > 0 ? maxPagesPerDoc : null,
        maxProjectImages: isDeep
          ? Math.max(0, Math.min(100, Number(maxProjectImages ?? 60)))
          : 0,
        projectIds,
        projectsFile,
        totalProjects: 0,
        projectsCompleted: 0,
        projectsResumed: 0,
        currentProjectName: null,
        currentStep: null,
        docsCompleted: 0,
        docsTotal: 0,
        pagesCompleted: 0,
        pagesTotal: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        tokenUsage: emptyTokenUsage(),
        decisionsByProject: new Map(),
        cachedDecisionsFiles: { floorPlanCsv: null, reraCsv: null },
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
        csv: summary ? formatIntelSummaryCsv(job.results, { decisionsByProject: job.decisionsByProject }) : formatIntelCsv(job.results),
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
