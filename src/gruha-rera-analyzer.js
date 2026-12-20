import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  classifyReraDocument,
  RERA_DOCUMENT_TYPES,
  resolveReraTypeById,
} from './decisions.js';
import { normalizeImageForAnalysis } from './image-resize.js';
import { renderPdfFirstPageFromBuffer } from './pdf-pages.js';
import {
  buildGruhaHeaders,
  defaultOrigin,
  escapeCsvCell,
  extractErrorDetails,
  fetchGruhaProjects,
  makeHttpError,
  parseCsv,
  parseRateLimitHeader,
  parseRetryAfterMs,
  POLYGON_TIERS,
  resolveLiveCookie,
  withRetries,
} from './gruha-projects-analyzer.js';

const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_RERA_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export const BROKEN_FILE_LABEL = 'Broken / Empty File';

export const RERA_CLASSIFICATION_MODES = ['ai_all', 'hybrid', 'rules_only'];

export const RERA_CATEGORY_GROUPS = [
  ...new Set(RERA_DOCUMENT_TYPES.map((entry) => entry.categoryGroup)),
  BROKEN_FILE_LABEL,
];

export const RERA_CSV_HEADERS = [
  'project_id',
  'project_name',
  'tier',
  'has_polygon',
  'document_id',
  'document_label',
  'category_group',
  'document_type',
  'file_size',
  'content_type',
  'source',
  'confidence',
  'classification_method',
  'input_tokens',
  'status',
  'error',
];

const FILENAME_RULES = [
  {
    typeId: 'placeholder_na',
    name: 'explicit_placeholder',
    pattern: /(?:not[_ ]?available|not[_ ]?applicable|not[_ ]?applicab|^n\/a$|^na$|^n[_ ]?a$|^nil$|^none$)/i,
  },
  // Affidavits checked before NOCs/JDA because titles like "Affidavit for BESCOM NOC" or "JDA Affidavit" are affidavits.
  {
    typeId: 'form_b_affidavit',
    name: 'form_b_affidavit',
    pattern: /form[_ ]?b\b/i,
  },
  {
    typeId: 'section_3_affidavit',
    name: 'section_3_affidavit',
    pattern: /sec(?:tion)?[_ ]?3\b/i,
  },
  {
    typeId: 'jda_affidavit',
    name: 'jda_affidavit',
    pattern: /\bjda\b.*\b(?:affidavit|undertaking)\b|\b(?:affidavit|undertaking)\b.*\bjda\b/i,
  },
  {
    typeId: 'affidavit_undertaking',
    name: 'affidavit_undertaking',
    pattern: /(?:affidavit|undertaking|self[_ ]?declaration|\bdeclaration\b)/i,
  },
  // Taxes & Payment Receipts checked before utility NOCs so e.g. BESCOM_Payment_receipt or Water_Tax map cleanly.
  {
    typeId: 'property_tax',
    name: 'property_tax',
    pattern: /(?:property[_ ]?tax|house[_ ]?tax|municipal[_ ]?tax|tax[_ ]?paid)/i,
  },
  {
    typeId: 'water_tax',
    name: 'water_tax',
    pattern: /(?:water[_ ]?tax|water[_ ]?bill|water[_ ]?charges)/i,
  },
  {
    typeId: 'payment_receipt',
    name: 'payment_receipt',
    pattern: /(?:payment[_ ]?receipt|\bchallan\b|fee[_ ]?receipt)/i,
  },
  // Buyer Agreements
  {
    typeId: 'allotment_letter',
    name: 'allotment_letter',
    pattern: /allot[e]?ment/i,
  },
  {
    typeId: 'agreement_for_sale',
    name: 'agreement_for_sale',
    pattern: /(?:agreement[_ ]?for[_ ]?sale|\bats\b|\bafs\b|sale[_ ]?agreement|construction[_ ]?agreement|proforma[_ ]?(?:agreement|sale))/i,
  },
  // RERA Registration
  {
    typeId: 'rera_reply_order',
    name: 'rera_reply_order',
    pattern: /rera[_ ]?(?:reply|ext|extension|corrigendum|order)/i,
  },
  {
    typeId: 'rera_certificate',
    name: 'rera_certificate',
    pattern: /rera[_ ]?(?:cert|certificate|reg|registration|acknowledg(?:e)?ment)/i,
  },
  // Approvals & Licenses (checked before plans so Clarification_on_building_license -> Building License)
  {
    typeId: 'building_license',
    name: 'building_license',
    pattern: /(?:building[_ ]?licen[cs]e|approved[_ ]?licen[cs]e)/i,
  },
  {
    typeId: 'work_order',
    name: 'work_order',
    pattern: /work[_ ]?order/i,
  },
  {
    typeId: 'commencement_certificate',
    name: 'commencement_certificate',
    pattern: /(?:commencement[_ ]?cert|\bcc\b)/i,
  },
  {
    typeId: 'occupancy_certificate',
    name: 'occupancy_certificate',
    pattern: /(?:occupancy[_ ]?cert|\boc\b)/i,
  },
  {
    typeId: 'plan_sanction_order',
    name: 'plan_sanction_order',
    pattern: /(?:plan[_ ]?sanction|sanction[_ ]?(?:letter|order))/i,
  },
  // NOC & Clearances
  {
    typeId: 'water_noc_bwssb',
    name: 'water_noc_bwssb',
    pattern: /(?:bwssb|water[_ ]?noc|water[_ ]?source)/i,
  },
  {
    typeId: 'electricity_noc_bescom',
    name: 'electricity_noc_bescom',
    pattern: /(?:bescom|power[_ ]?noc|electricity[_ ]?noc)/i,
  },
  {
    typeId: 'fire_noc',
    name: 'fire_noc',
    pattern: /(?:fire[_ ]?noc|fire[_ ]?clearance|fire[_ ]?safety)/i,
  },
  {
    typeId: 'airport_noc',
    name: 'airport_noc',
    pattern: /(?:\baai\b|\bhal\b|airport|height[_ ]?clearance)/i,
  },
  {
    typeId: 'pollution_noc_kspcb',
    name: 'pollution_noc_kspcb',
    pattern: /(?:kspcb|pollution|\bcfo\b|\bcfe\b)/i,
  },
  {
    typeId: 'environmental_clearance',
    name: 'environmental_clearance',
    pattern: /(?:environment(?:al)?[_ ]?clearance|moef|seiaa)/i,
  },
  {
    typeId: 'groundwater_noc_kgwa',
    name: 'groundwater_noc_kgwa',
    pattern: /(?:kgwa|groundwater)/i,
  },
  {
    typeId: 'telecom_noc_bsnl',
    name: 'telecom_noc_bsnl',
    pattern: /(?:bsnl|telecom)/i,
  },
  {
    typeId: 'tree_forest_noc',
    name: 'tree_forest_noc',
    pattern: /(?:tree[_ ]?cutting|forest[_ ]?clearance|forest[_ ]?noc)/i,
  },
  {
    typeId: 'metro_rail_lift_noc',
    name: 'metro_rail_lift_noc',
    pattern: /(?:bmrcl|metro[_ ]?noc|railway|\blift\b|urban[_ ]?arts|controller[_ ]?of[_ ]?explosives|traffic[_ ]?noc)/i,
  },
  {
    typeId: 'other_noc',
    name: 'other_noc',
    pattern: /(?:\bnoc\b|neighbouring[_ ]?properties)/i,
  },
  // Plans & Drawings (individual_floor_plan checked before floor_plan)
  {
    typeId: 'individual_floor_plan',
    name: 'individual_floor_plan',
    pattern: /(?:individual[_ ]?floor[_ ]?plan|unit[_ ]?(?:floor[_ ]?)?plan|flat[_ ]?plan|villa[_ ]?plan|\b[1-5]\s*bhk\b)/i,
  },
  {
    typeId: 'master_plan',
    name: 'master_plan',
    pattern: /(?:master[_ ]?plan|site[_ ]?plan|development[_ ]?plan|modified[_ ]?dp|\bdp\b|layout[_ ]?plan)/i,
  },
  {
    typeId: 'floor_plan',
    name: 'floor_plan',
    pattern: /(?:floor[_ ]?plan|(?:ground|basement|stilt|terrace|typical|first|second|third|fourth|\d+(?:st|nd|rd|th))[_ ]*(?:to[_ ]*\d+(?:st|nd|rd|th)[_ ]*)?(?:and[_ ]*terrace[_ ]*)?floor|basement[_ ]?plan|terrace[_ ]?plan|building[_ ]?plan|sanctioned[_ ]?plan|approved[_ ]?drawing)/i,
  },
  {
    typeId: 'stp_drawing_report',
    name: 'stp_drawing_report',
    pattern: /\bstp\b/i,
  },
  {
    typeId: 'cdp_map',
    name: 'cdp_map',
    pattern: /\bcdp\b/i,
  },
  {
    typeId: 'elevation_drawing',
    name: 'elevation_drawing',
    pattern: /elevation/i,
  },
  // Land Title & Revenue
  {
    typeId: 'sale_deed',
    name: 'sale_deed',
    pattern: /(?:sale[_ ]?deed|mother[_ ]?deed)/i,
  },
  {
    typeId: 'relinquishment_other_deed',
    name: 'relinquishment_other_deed',
    pattern: /(?:relinquishment|partition[_ ]?deed|gift[_ ]?deed|release[_ ]?deed|rectification[_ ]?deed)/i,
  },
  {
    typeId: 'title_report_legal_opinion',
    name: 'title_report_legal_opinion',
    pattern: /(?:title[_ ]?report|title[_ ]?doc|legal[_ ]?opinion)/i,
  },
  {
    typeId: 'encumbrance_certificate',
    name: 'encumbrance_certificate',
    pattern: /(?:encumbrance|\bec\b)/i,
  },
  {
    typeId: 'khata',
    name: 'khata',
    pattern: /kh?ath?a/i,
  },
  {
    typeId: 'conversion_order',
    name: 'conversion_order',
    pattern: /conversion[_ ]?order/i,
  },
  {
    typeId: 'mutation_register',
    name: 'mutation_register',
    pattern: /(?:\bmr\b|mutation)/i,
  },
  {
    typeId: 'land_survey_revenue',
    name: 'land_survey_revenue',
    pattern: /(?:akarband|phodi|hissa|tippani|\brtc\b|pahani|record[_ ]?of[_ ]?rights)/i,
  },
  {
    typeId: 'power_of_attorney',
    name: 'power_of_attorney',
    pattern: /(?:\bgpa\b|power[_ ]?of[_ ]?attorney)/i,
  },
  {
    typeId: 'jda_sharing_agreement',
    name: 'jda_sharing_agreement',
    pattern: /(?:\bjda\b|joint[_ ]?development|sharing[_ ]?agreement)/i,
  },
  {
    typeId: 'family_tree_death_cert',
    name: 'family_tree_death_cert',
    pattern: /(?:genealog|family[_ ]?tree|death[_ ]?cert)/i,
  },
  {
    typeId: 'village_map_adlr_sketch',
    name: 'village_map_adlr_sketch',
    pattern: /(?:adlr|village[_ ]?map|survey[_ ]?sketch|survey[_ ]?doc|key[_ ]?plan|location[_ ]?map)/i,
  },
  // Financials & Tax Statements
  {
    typeId: 'income_tax_return',
    name: 'income_tax_return',
    pattern: /(?:\bitr\d?\b|income[_ ]?tax)/i,
  },
  {
    typeId: 'balance_sheet',
    name: 'balance_sheet',
    pattern: /(?:balance[_ ]?sheet|\bbs\b)/i,
  },
  {
    typeId: 'profit_loss',
    name: 'profit_loss',
    pattern: /(?:profit[_ ]*(?:and|&)?[_ ]*(?:loss|account)|profit[_ ]?loss|\bp[_ ]?l\b)/i,
  },
  {
    typeId: 'cash_flow',
    name: 'cash_flow',
    pattern: /(?:cash[_ ]?flow|cashflow|\bcf\b)/i,
  },
  {
    typeId: 'auditor_report',
    name: 'auditor_report',
    pattern: /audit(?:or)?[_ ]?report/i,
  },
  {
    typeId: 'director_report',
    name: 'director_report',
    pattern: /director(?:s)?[_ ]?report/i,
  },
  {
    typeId: 'financial_statement',
    name: 'financial_statement',
    pattern: /(?:signed[_ ]?fs|financial[_ ]?statement)/i,
  },
  {
    typeId: 'cost_funding_estimate',
    name: 'cost_funding_estimate',
    pattern: /(?:estimated[_ ]?cost|estimation|sources?[_ ]?of[_ ]?funds|land[_ ]?cost|ca[_ ]?cert)/i,
  },
  // Technical & Project Specs
  {
    typeId: 'structural_stability_cert',
    name: 'structural_stability_cert',
    pattern: /(?:structural|stability[_ ]?cert|architect[_ ]?cert|engineer[_ ]?cert|soil[_ ]?test)/i,
  },
  {
    typeId: 'technical_specs',
    name: 'technical_specs',
    pattern: /specification/i,
  },
  {
    typeId: 'unit_breakup_area',
    name: 'unit_breakup_area',
    pattern: /(?:area[_ ]?bifurcation|break[_ ]?up)/i,
  },
  {
    typeId: 'amenities_common_area',
    name: 'amenities_common_area',
    pattern: /(?:amenities|common[_ ]?area)/i,
  },
  {
    typeId: 'project_brochure',
    name: 'project_brochure',
    pattern: /brochure/i,
  },
];

const LEGACY_CATEGORY_FALLBACK = {
  RERA_REGISTRATION: 'rera_reply_order',
  FLOOR_PLANS: 'floor_plan',
  SITE_AND_APPROVED_DRAWINGS: 'village_map_adlr_sketch',
  NOC_AND_CLEARANCES: 'other_noc',
  LAND_TITLE_AND_REVENUE: 'title_report_legal_opinion',
  APPROVALS_AND_LICENSES: 'plan_sanction_order',
  FINANCIALS_AND_TAX: 'financial_statement',
  BUYER_AGREEMENTS: 'agreement_for_sale',
  AFFIDAVITS_AND_DECLARATIONS: 'affidavit_undertaking',
  TECHNICAL_AND_SPECS: 'technical_specs',
  PLACEHOLDER_OR_NA: 'placeholder_na',
  OTHER_MISC: 'other_document',
};

/** Formats raw byte size into human-readable `B`, `KB`, or `MB` string for Ops CSV and UI. */
export function formatFileSize(bytes) {
  if (bytes === null || bytes === undefined || bytes === '') return '';
  const num = Number(bytes);
  if (!Number.isFinite(num) || num < 0) return '';
  if (num === 0) return '0 B';
  if (num < 1024) return `${Math.round(num)} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

function parseFileSizeToBytes(sizeText) {
  const clean = String(sizeText ?? '').trim();
  if (!clean) return null;
  const match = clean.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)$/i);
  if (!match) {
    const raw = Number(clean);
    return Number.isFinite(raw) ? raw : null;
  }
  const value = Number(match[1]);
  const unit = match[2].toUpperCase();
  if (unit === 'B') return Math.round(value);
  if (unit === 'KB') return Math.round(value * 1024);
  if (unit === 'MB') return Math.round(value * 1024 * 1024);
  if (unit === 'GB') return Math.round(value * 1024 * 1024 * 1024);
  return null;
}

function stripReraPrefixAndExtension(label) {
  let clean = String(label ?? '').trim();
  clean = clean.replace(/^RERA\s*:\s*/i, '');
  clean = clean.replace(/\.[a-z0-9]{2,5}$/i, '');
  return clean.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Deterministically classifies a RERA document from metadata and filename into plain-English
 * `categoryGroup` and `documentType`. Returns null when ambiguous so AI fallback can inspect it.
 */
export function classifyReraByFilename(
  label,
  { contentType = '', fileSizeBytes = null, source = '', imageType = '' } = {},
) {
  const normalizedMime = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  if ((fileSizeBytes === 0 && source === 'project_documents') || normalizedMime === 'text/html') {
    return {
      categoryGroup: BROKEN_FILE_LABEL,
      documentType: BROKEN_FILE_LABEL,
      category: BROKEN_FILE_LABEL,
      confidence: 1,
      method: 'metadata_rule',
      matchedRule: 'empty_or_html',
    };
  }
  if (imageType === 'rera_certificate') {
    const resolved = resolveReraTypeById('rera_certificate');
    return {
      categoryGroup: resolved.categoryGroup,
      documentType: resolved.documentType,
      category: resolved.documentType,
      confidence: 0.99,
      method: 'metadata_rule',
      matchedRule: 'rera_certificate_image_type',
    };
  }

  const normalizedName = stripReraPrefixAndExtension(label);
  if (!normalizedName) return null;

  for (const rule of FILENAME_RULES) {
    if (rule.pattern.test(normalizedName)) {
      const resolved = resolveReraTypeById(rule.typeId);
      return {
        categoryGroup: resolved.categoryGroup,
        documentType: resolved.documentType,
        category: resolved.documentType,
        confidence: 0.95,
        method: 'filename_rule',
        matchedRule: rule.name,
      };
    }
  }
  return null;
}

/** Formats a single RERA categorization record as a CSV row (no trailing newline). */
export function formatReraAnalysisRow(row) {
  const fileSize = row.fileSize || formatFileSize(row.fileSizeBytes);
  return [
    row.projectId,
    row.projectName,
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
    .join(',');
}

/** Formats an array of RERA categorization records as an RFC-4180 CSV document. */
export function formatReraAnalysisCsv(rows) {
  const lines = [RERA_CSV_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(formatReraAnalysisRow(row));
  }
  return `${lines.join('\r\n')}\r\n`;
}

function toOptionalBoolean(value) {
  const clean = String(value ?? '').trim().toLowerCase();
  if (clean === 'true') return true;
  if (clean === 'false') return false;
  return '';
}

function toOptionalNumber(value) {
  const clean = String(value ?? '').trim();
  if (!clean) return '';
  const num = Number(clean);
  return Number.isFinite(num) ? num : '';
}

function resolveLegacyClassification({ documentLabel, contentType, fileSizeBytes, source, legacyCategory }) {
  if (legacyCategory === 'EMPTY_OR_BROKEN') {
    return { categoryGroup: BROKEN_FILE_LABEL, documentType: BROKEN_FILE_LABEL };
  }
  const ruleMatch = classifyReraByFilename(documentLabel, { contentType, fileSizeBytes, source });
  if (ruleMatch) {
    return { categoryGroup: ruleMatch.categoryGroup, documentType: ruleMatch.documentType };
  }
  const fallbackId = LEGACY_CATEGORY_FALLBACK[legacyCategory];
  const resolved = resolveReraTypeById(fallbackId);
  return { categoryGroup: resolved.categoryGroup, documentType: resolved.documentType };
}

/**
 * Loads previously completed RERA file keys and sentinel rows from a rera-files CSV
 * (supporting both current Ops schema and legacy 17-column schema) so resume and
 * --reformat preserve all work with zero re-scoring.
 */
export async function loadCompletedReraFromCsv(csvPath, { requireAiVerified = false } = {}) {
  if (!csvPath || !existsSync(csvPath)) {
    return {
      exists: false,
      needsHeaderUpgrade: false,
      skippedUnverifiedCount: 0,
      completedKeys: new Set(),
      completedProjectIds: new Set(),
      projectOkCounts: new Map(),
      skippedNoPolygonProjectIds: new Set(),
      noReraProjectIds: new Set(),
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
      skippedUnverifiedCount: 0,
      completedKeys: new Set(),
      completedProjectIds: new Set(),
      projectOkCounts: new Map(),
      skippedNoPolygonProjectIds: new Set(),
      noReraProjectIds: new Set(),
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
      skippedUnverifiedCount: 0,
      completedKeys: new Set(),
      completedProjectIds: new Set(),
      projectOkCounts: new Map(),
      skippedNoPolygonProjectIds: new Set(),
      noReraProjectIds: new Set(),
      existingRows: [],
      existingCsvRows: [],
      endsWithNewline: true,
    };
  }

  const headers = parsed[0].map((h) => h.trim());
  const needsHeaderUpgrade = headers.join(',') !== RERA_CSV_HEADERS.join(',');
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
  const noReraProjectIds = new Set();
  const projectStats = new Map();
  let lastProjectId = null;
  let skippedUnverifiedCount = 0;

  for (let i = 1; i < parsed.length; i++) {
    const cells = parsed[i];
    const projectId = get(cells, 'project_id').trim();
    const documentId = get(cells, 'document_id').trim();
    const status = get(cells, 'status').trim();
    if (!projectId) continue;
    lastProjectId = projectId;

    let stats = projectStats.get(projectId);
    if (!stats) {
      stats = { okCount: 0, failCount: 0, doneEmptyCount: 0, unverifiedCount: 0 };
      projectStats.set(projectId, stats);
    }

    const hasPolygon = toOptionalBoolean(get(cells, 'has_polygon'));

    if (status === 'skipped_no_polygon' || status === 'no_rera_files') {
      stats.doneEmptyCount++;
      if (status === 'skipped_no_polygon') skippedNoPolygonProjectIds.add(projectId);
      if (status === 'no_rera_files') noReraProjectIds.add(projectId);
      const sentinelKey = `${projectId}:${status}`;
      if (!sentinelKeys.has(sentinelKey)) {
        sentinelKeys.add(sentinelKey);
        existingCsvRows.push({
          projectId,
          projectName: get(cells, 'project_name'),
          tier: get(cells, 'tier'),
          hasPolygon,
          documentId: '',
          documentLabel: '',
          categoryGroup: '',
          documentType: '',
          fileSize: '',
          fileSizeBytes: null,
          contentType: '',
          source: '',
          confidence: '',
          classificationMethod: '',
          inputTokens: '',
          status,
          error: get(cells, 'error'),
        });
      }
      continue;
    }

    const documentLabel = get(cells, 'document_label');
    const source = get(cells, 'source');
    const contentType = get(cells, 'content_type');
    const rawFileSizeBytes = toOptionalNumber(get(cells, 'file_size_bytes'));
    const rawFileSizeText = get(cells, 'file_size').trim();
    const fileSizeBytes = typeof rawFileSizeBytes === 'number'
      ? rawFileSizeBytes
      : parseFileSizeToBytes(rawFileSizeText);
    const fileSize = rawFileSizeText || formatFileSize(fileSizeBytes);

    if (status !== 'ok') {
      stats.failCount++;
      existingCsvRows.push({
        projectId,
        projectName: get(cells, 'project_name'),
        tier: get(cells, 'tier'),
        hasPolygon,
        documentId,
        documentLabel,
        categoryGroup: get(cells, 'category_group').trim(),
        documentType: get(cells, 'document_type').trim(),
        fileSize,
        fileSizeBytes,
        contentType,
        source,
        confidence: '',
        classificationMethod: '',
        inputTokens: '',
        status,
        error: get(cells, 'error'),
      });
      continue;
    }

    if (!documentId) continue;

    let categoryGroup = get(cells, 'category_group').trim();
    let documentType = get(cells, 'document_type').trim();
    const legacyCategory = get(cells, 'rera_category').trim();

    if (!categoryGroup || !documentType) {
      const upgraded = resolveLegacyClassification({
        documentLabel,
        contentType,
        fileSizeBytes,
        source,
        legacyCategory,
      });
      categoryGroup = upgraded.categoryGroup;
      documentType = upgraded.documentType;
    }

    const classificationMethod = get(cells, 'classification_method').trim();
    if (requireAiVerified && !classificationMethod.startsWith('gemini_') && categoryGroup !== BROKEN_FILE_LABEL) {
      stats.unverifiedCount++;
      skippedUnverifiedCount++;
      continue;
    }

    stats.okCount++;
    const key = `${projectId}:${documentId}`;
    if (completedKeys.has(key)) continue;
    completedKeys.add(key);

    const row = {
      projectId,
      projectName: get(cells, 'project_name'),
      tier: get(cells, 'tier'),
      hasPolygon,
      documentId,
      documentLabel,
      categoryGroup,
      documentType,
      fileSize,
      fileSizeBytes,
      contentType,
      source,
      confidence: toOptionalNumber(get(cells, 'confidence')),
      classificationMethod,
      inputTokens: toOptionalNumber(get(cells, 'input_tokens')) || 0,
      fileUrl: `/v1/rera/files/${encodeURIComponent(documentId)}`,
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
    if (
      stats.failCount === 0
      && stats.unverifiedCount === 0
      && (stats.doneEmptyCount > 0 || (stats.okCount > 0 && projectId !== lastProjectId))
    ) {
      completedProjectIds.add(projectId);
    }
  }

  return {
    exists: true,
    needsHeaderUpgrade,
    skippedUnverifiedCount,
    completedKeys,
    completedProjectIds,
    projectOkCounts,
    skippedNoPolygonProjectIds,
    noReraProjectIds,
    existingRows,
    existingCsvRows,
    endsWithNewline: raw.endsWith('\n') || raw.endsWith('\r'),
  };
}

/**
 * Rewrites an existing RERA CSV file in place with human-readable file sizes (KB/MB) and
 * plain-English category_group + document_type columns, using zero API calls.
 */
export async function reformatReraCsvFile(csvPath) {
  const resolved = path.resolve(csvPath);
  const checkpoint = await loadCompletedReraFromCsv(resolved);
  if (!checkpoint.exists) {
    throw new Error(`RERA CSV file not found or empty: ${resolved}`);
  }
  await writeFile(resolved, formatReraAnalysisCsv(checkpoint.existingCsvRows), 'utf8');
  const summary = computeReraCategorySummary({
    results: checkpoint.existingRows,
    noReraProjectIds: checkpoint.noReraProjectIds,
    projectsSkippedNoPolygon: checkpoint.skippedNoPolygonProjectIds.size,
  });
  return {
    csvPath: resolved,
    totalCsvRows: checkpoint.existingCsvRows.length,
    totalFiles: checkpoint.existingRows.length,
    summary,
  };
}

/** Lists existing RERA analysis CSV reports inside reportsDir, newest first. */
export async function listReraReportCsvs(reportsDir = path.resolve(process.cwd(), 'reports')) {
  if (!existsSync(reportsDir)) return [];
  const entries = await readdir(reportsDir, { withFileTypes: true });
  const reports = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.csv')) continue;
    const fullPath = path.join(reportsDir, entry.name);
    if (!entry.name.startsWith('rera-files-')) {
      const head = await readFile(fullPath, 'utf8').catch(() => '');
      const firstLine = head.split(/\r?\n/, 1)[0] ?? '';
      if (!firstLine.includes(',category_group,document_type,') && !firstLine.includes(',rera_category,')) continue;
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

/**
 * Fetches one Gruha project detail record and extracts RERA documents from
 * project.project_documents and rera_certificate entries from project.project_images.
 */
export async function fetchGruhaProjectReraFiles(
  projectId,
  {
    origin = defaultOrigin(),
    tier = '',
    fallbackName = '',
    cookie,
    fetchImpl = fetch,
  } = {},
) {
  const root = new URL(origin);
  const activeCookie = resolveLiveCookie(cookie);
  const url = new URL(`/api/public/projects/${encodeURIComponent(projectId)}`, root);
  url.searchParams.set('unit_limit', '10');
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
  const files = [];

  const collectFile = ({
    documentId,
    documentLabel = '',
    rawUrl,
    contentType = '',
    fileSizeBytes = null,
    source = 'project_documents',
    imageType = '',
  }) => {
    const normalizedMime = String(contentType ?? '').split(';')[0].trim().toLowerCase();
    if (normalizedMime === 'application/geo+json') return;
    if (!documentId || !rawUrl || seen.has(documentId)) return;

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, root);
    } catch {
      return;
    }
    if (parsedUrl.origin !== root.origin || parsedUrl.pathname !== '/api/public/images') return;

    seen.add(documentId);
    const bytesNum = typeof fileSizeBytes === 'number' && Number.isFinite(fileSizeBytes) ? fileSizeBytes : null;
    files.push({
      projectId,
      projectName,
      tier,
      documentId,
      documentLabel: String(documentLabel || documentId).trim(),
      contentType: normalizedMime || 'application/octet-stream',
      fileSizeBytes: bytesNum,
      fileSize: formatFileSize(bytesNum),
      source,
      imageType,
      sourceUrl: parsedUrl,
    });
  };

  for (const doc of detail.project?.project_documents ?? detail.project_documents ?? []) {
    if (!doc || typeof doc !== 'object') continue;
    const label = String(doc.document_label ?? '');
    if (!/^RERA\s*:/i.test(label) && !/\brera\b/i.test(label)) continue;
    collectFile({
      documentId: doc.document_id ?? doc.project_document_id,
      documentLabel: label,
      rawUrl: doc.signed_url ?? doc.url ?? doc.signedUrl ?? doc.presigned_url,
      contentType: doc.content_type,
      fileSizeBytes: doc.file_size_bytes,
      source: 'project_documents',
      imageType: '',
    });
  }

  for (const img of detail.project?.project_images ?? detail.project_images ?? []) {
    if (!img || typeof img !== 'object') continue;
    const imageType = String(img.image_type ?? '');
    if (img.source !== 'rera_sync' && !/rera/i.test(imageType)) continue;
    collectFile({
      documentId: img.document_id ?? img.project_image_id,
      documentLabel: imageType ? `RERA: ${imageType}` : 'RERA: rera_certificate',
      rawUrl: img.signed_url ?? img.presigned_url ?? img.signedUrl,
      contentType: img.content_type,
      fileSizeBytes: null,
      source: img.source ?? 'rera_sync',
      imageType,
    });
  }

  return { projectName, hasPolygon, files, rateLimit };
}

function computeReraCategorySummary(job) {
  const groupCounts = {};
  const typeCounts = {};
  const groupProjectSets = new Map();
  const typeProjectSets = new Map();
  const reraProjectIds = new Set();

  for (const group of RERA_CATEGORY_GROUPS) {
    groupCounts[group] = 0;
    groupProjectSets.set(group, new Set());
  }

  for (const row of job.results) {
    if (!row.projectId || row.status !== 'ok') continue;
    reraProjectIds.add(row.projectId);
    const group = row.categoryGroup || 'Other Document';
    const docType = row.documentType || 'Other Document';
    groupCounts[group] = (groupCounts[group] ?? 0) + 1;
    typeCounts[docType] = (typeCounts[docType] ?? 0) + 1;

    let gSet = groupProjectSets.get(group);
    if (!gSet) {
      gSet = new Set();
      groupProjectSets.set(group, gSet);
    }
    gSet.add(row.projectId);

    let tSet = typeProjectSets.get(docType);
    if (!tSet) {
      tSet = new Set();
      typeProjectSets.set(docType, tSet);
    }
    tSet.add(row.projectId);
  }

  const projectsByGroup = {};
  for (const [group, set] of groupProjectSets) {
    projectsByGroup[group] = set.size;
  }
  const projectsByType = {};
  for (const [docType, set] of typeProjectSets) {
    projectsByType[docType] = set.size;
  }

  return {
    groupCounts,
    typeCounts,
    projectsByGroup,
    projectsByType,
    projectsWithReraFiles: reraProjectIds.size,
    projectsWithNoReraFiles: job.noReraProjectIds.size,
    projectsSkippedNoPolygon: job.projectsSkippedNoPolygon,
  };
}

/**
 * Coordinates project-by-project Gruha RERA file discovery, hybrid rule + Gemini Decisions
 * classification, incremental CSV persistence, and file preview proxying.
 */
export function createReraAnalyzer({
  origin = defaultOrigin(),
  client,
  fetchImpl = fetch,
  classify = classifyReraDocument,
  reportsDir = path.resolve(process.cwd(), 'reports'),
  concurrency = 4,
  requestDelayMs = 300,
  cookie,
  verbose = true,
} = {}) {
  const root = new URL(origin);
  const jobs = new Map();
  const fileRegistry = new Map();
  const log = (message) => {
    if (verbose) console.log(`[rera] ${message}`);
  };
  const logError = (message) => {
    if (verbose) console.error(`[rera] ${message}`);
  };

  function prune() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
    }
  }

  async function downloadProtectedFile(entry, activeCookie, allowRefresh = true) {
    const response = await fetchImpl(entry.url, {
      headers: buildGruhaHeaders(
        {
          origin: root.origin,
          referer: `${root.origin}/`,
          accept: entry.contentType || '*/*',
        },
        activeCookie,
      ),
    });
    if (response.status === 403 && allowRefresh && entry.projectId) {
      const refreshed = await fetchGruhaProjectReraFiles(entry.projectId, {
        origin,
        cookie: activeCookie,
        fetchImpl,
      });
      for (const item of refreshed.files) {
        fileRegistry.set(item.documentId, {
          url: item.sourceUrl,
          contentType: item.contentType,
          documentLabel: item.documentLabel,
          projectId: item.projectId,
        });
      }
      const nextEntry = fileRegistry.get(entry.documentId);
      if (!nextEntry) throw makeHttpError('Gruha RERA file URL expired and could not be refreshed', 404);
      return downloadProtectedFile({ ...nextEntry, documentId: entry.documentId }, activeCookie, false);
    }
    if (!response.ok) {
      const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers?.get?.('retry-after')) : 0;
      throw makeHttpError(`Gruha RERA file API returned HTTP ${response.status}`, response.status, retryAfterMs);
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (contentLength > MAX_RERA_DOWNLOAD_BYTES) {
      throw makeHttpError('Gruha RERA file exceeds 25 MiB download limit', 413);
    }
    const rawBytes = Buffer.from(await response.arrayBuffer());
    if (rawBytes.length > MAX_RERA_DOWNLOAD_BYTES) {
      throw makeHttpError('Gruha RERA file exceeds 25 MiB download limit', 413);
    }
    const rawMime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || entry.contentType || 'application/octet-stream';
    const fileName = String(entry.documentLabel || entry.documentId || 'rera-document')
      .replace(/^RERA\s*:\s*/i, '')
      .replace(/[^\w.\- ]+/g, '_');
    return { bytes: rawBytes, mimeType: rawMime, fileName };
  }

  function snapshot(job, since) {
    return {
      id: job.id,
      status: job.status,
      classificationMode: job.classificationMode,
      onlyWithPolygon: job.onlyWithPolygon,
      useAiFallback: job.classificationMode !== 'rules_only',
      projectsTotal: job.projectsTotal,
      projectsCompleted: job.projectsCompleted,
      projectsSkippedCached: job.projectsSkippedCached,
      projectsSkippedNoPolygon: job.projectsSkippedNoPolygon,
      projectsFailed: job.projectsFailed,
      currentProjectId: job.currentProjectId,
      currentProjectName: job.currentProjectName,
      filesDiscovered: job.filesDiscovered,
      filesProcessed: job.filesProcessed,
      filesSkippedCached: job.filesSkippedCached,
      filesClassifiedByRule: job.filesClassifiedByRule,
      filesClassifiedByAi: job.filesClassifiedByAi,
      filesFailed: job.filesFailed,
      totalInputTokens: job.totalInputTokens,
      csvFileName: job.csvFileName,
      csvPath: job.csvPath,
      resumedFromCsv: job.resumedFromCsv,
      categorySummary: computeReraCategorySummary(job),
      results: since === undefined ? [...job.results] : job.results.slice(since),
      error: job.error,
    };
  }

  async function run(job, { maxProjects, offset = 0, tiers, resumeCsvPath, inputProjects, onlyWithPolygon = false, classificationMode = 'ai_all' }) {
    const activeCookie = resolveLiveCookie(cookie);
    let appendChain = Promise.resolve();
    const queueCsvRow = (row) => {
      job.csvRows.push(row);
      appendChain = appendChain.then(() => appendFile(job.csvPath, `${formatReraAnalysisRow(row)}\r\n`, 'utf8'));
      return appendChain;
    };

    try {
      log(`Starting RERA job ${job.id.slice(0, 8)} (mode=${classificationMode}) -> ${job.csvPath}${resumeCsvPath ? ' (resume mode)' : ''}`);
      await mkdir(path.dirname(job.csvPath), { recursive: true });
      let completedKeys = new Set();
      let completedProjectIds = new Set();
      let projectOkCounts = new Map();

      if (resumeCsvPath) {
        const checkpoint = await loadCompletedReraFromCsv(job.csvPath, {
          requireAiVerified: classificationMode === 'ai_all',
        });
        if (checkpoint.exists) {
          completedKeys = checkpoint.completedKeys;
          completedProjectIds = checkpoint.completedProjectIds;
          projectOkCounts = checkpoint.projectOkCounts;
          for (const id of checkpoint.noReraProjectIds) job.noReraProjectIds.add(id);
          for (const id of checkpoint.skippedNoPolygonProjectIds) job.skippedNoPolygonProjectIds.add(id);
          job.results.push(...checkpoint.existingRows);
          job.csvRows.push(...checkpoint.existingCsvRows);
          if (checkpoint.needsHeaderUpgrade || checkpoint.skippedUnverifiedCount > 0) {
            await writeFile(job.csvPath, formatReraAnalysisCsv(checkpoint.existingCsvRows), 'utf8');
            log(`Rewrote checkpoint CSV (${completedKeys.size} AI/broken rows kept, ${checkpoint.skippedUnverifiedCount} filename-rule rows queued for Gemini verification)`);
          } else if (!checkpoint.endsWithNewline) {
            await appendFile(job.csvPath, '\r\n', 'utf8');
          }
          log(`Loaded ${completedKeys.size} completed files (${completedProjectIds.size} finished projects) from checkpoint ${job.csvFileName}`);
        } else {
          await writeFile(job.csvPath, `${RERA_CSV_HEADERS.join(',')}\r\n`, 'utf8');
        }
      } else {
        await writeFile(job.csvPath, `${RERA_CSV_HEADERS.join(',')}\r\n`, 'utf8');
      }

      const logRateLimitRetry = ({ attempt, delayMs, status, context }) => {
        if (status === 429) {
          log(`Rate limited (HTTP 429) on ${context} — waiting ${(delayMs / 1000).toFixed(1)}s before retry #${attempt}...`);
        }
      };

      let projects;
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
      }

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
      log(`Ready to scan RERA files across ${job.projectsTotal} projects (concurrency=${concurrency}, cookie=${activeCookie?.trim() ? 'configured' : 'none'})`);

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
          job.filesDiscovered += cachedOk;
          job.filesProcessed += cachedOk;
          job.filesSkippedCached += cachedOk;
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
            () => fetchGruhaProjectReraFiles(project.projectId, {
              origin,
              tier: project.tier,
              fallbackName: project.projectName,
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
            hasPolygon: project.hasPolygon ?? '',
            documentId: '',
            documentLabel: '',
            categoryGroup: '',
            documentType: '',
            fileSize: '',
            fileSizeBytes: null,
            contentType: '',
            source: '',
            confidence: '',
            classificationMethod: '',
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
            hasPolygon: false,
            documentId: '',
            documentLabel: '',
            categoryGroup: '',
            documentType: '',
            fileSize: '',
            fileSizeBytes: null,
            contentType: '',
            source: '',
            confidence: '',
            classificationMethod: '',
            inputTokens: '',
            status: 'skipped_no_polygon',
            error: '',
          });
          job.projectsCompleted++;
          if (await handleProactiveQuota()) break;
          continue;
        }

        const totalFiles = detail.files.length;
        log(`[Project ${projectIndex + 1}/${job.projectsTotal}] ${detail.projectName} (${project.projectId}) — ${totalFiles} RERA files`);

        if (totalFiles === 0) {
          job.noReraProjectIds.add(project.projectId);
          await queueCsvRow({
            projectId: project.projectId,
            projectName: detail.projectName,
            tier: project.tier,
            hasPolygon: resolvedHasPolygon,
            documentId: '',
            documentLabel: '',
            categoryGroup: '',
            documentType: '',
            fileSize: '',
            fileSizeBytes: null,
            contentType: '',
            source: '',
            confidence: '',
            classificationMethod: '',
            inputTokens: '',
            status: 'no_rera_files',
            error: '',
          });
          job.projectsCompleted++;
          if (await handleProactiveQuota()) break;
          continue;
        }

        job.filesDiscovered += totalFiles;
        for (const item of detail.files) {
          fileRegistry.set(item.documentId, {
            url: item.sourceUrl,
            contentType: item.contentType,
            documentLabel: item.documentLabel,
            projectId: item.projectId,
          });
        }

        let index = 0;
        const workerCount = Math.min(concurrency, totalFiles);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!job.cancelled && !job.fatalError && index < totalFiles) {
              const itemIndex = index++;
              const item = detail.files[itemIndex];
              const key = `${item.projectId}:${item.documentId}`;
              try {
                if (completedKeys.has(key)) {
                  job.filesSkippedCached++;
                  job.filesProcessed++;
                  continue;
                }

                const isMetadataBroken = (item.fileSizeBytes === 0 && item.source === 'project_documents')
                  || item.contentType === 'text/html';

                let categoryGroup;
                let documentType;
                let confidence;
                let classificationMethod;
                let inputTokens = 0;
                let resolvedFileSize = item.fileSize || formatFileSize(item.fileSizeBytes);
                let resolvedFileBytes = item.fileSizeBytes;

                const inspectWithGemini = async () => {
                  let textExcerpt = '';
                  let image = null;
                  let sourceKind = 'filename_text';
                  let downloadedEmptyOrHtml = false;
                  try {
                    const fetched = await withRetries(
                      () => downloadProtectedFile({
                        documentId: item.documentId,
                        url: item.sourceUrl,
                        contentType: item.contentType,
                        documentLabel: item.documentLabel,
                        projectId: item.projectId,
                      }, activeCookie),
                      { onRetry: (info) => logRateLimitRetry({ ...info, context: `rera file ${item.documentId}` }) },
                    );
                    if (fetched.bytes) {
                      if (resolvedFileBytes === null || resolvedFileBytes === undefined) {
                        resolvedFileBytes = fetched.bytes.length;
                        resolvedFileSize = formatFileSize(resolvedFileBytes);
                      }
                      if (fetched.bytes.length === 0 || fetched.mimeType === 'text/html') {
                        downloadedEmptyOrHtml = true;
                      } else if (fetched.mimeType === 'application/pdf') {
                        const rendered = renderPdfFirstPageFromBuffer(fetched.bytes);
                        textExcerpt = rendered.textExcerpt;
                        if (rendered.image) {
                          image = { data: rendered.image.bytes.toString('base64'), mimeType: rendered.image.mimeType };
                          sourceKind = 'pdf_page1';
                        }
                      } else if (IMAGE_MIME_TYPES.has(fetched.mimeType)) {
                        const normalized = normalizeImageForAnalysis(fetched.bytes, fetched.mimeType);
                        image = { data: normalized.bytes.toString('base64'), mimeType: normalized.mimeType };
                        sourceKind = 'image';
                      }
                    }
                  } catch (dlError) {
                    const dlDetails = extractErrorDetails(dlError);
                    if (dlDetails.isFatalRateLimit) throw dlError;
                    // Oversized or non-fatal download failure falls back to filename-only text classification.
                  }

                  if (downloadedEmptyOrHtml) {
                    categoryGroup = BROKEN_FILE_LABEL;
                    documentType = BROKEN_FILE_LABEL;
                    confidence = 1;
                    classificationMethod = 'metadata_rule';
                    job.filesClassifiedByRule++;
                    return;
                  }

                  const aiResult = await withRetries(
                    () => classify(client, {
                      projectName: item.projectName,
                      documentLabel: item.documentLabel,
                      contentType: item.contentType,
                      textExcerpt,
                      image,
                    }),
                    { onRetry: (info) => logRateLimitRetry({ ...info, context: `gemini rera ${item.documentId}` }) },
                  );

                  categoryGroup = aiResult.categoryGroup || 'Other Document';
                  documentType = aiResult.documentType || aiResult.category || 'Other Document';
                  confidence = Number(aiResult.confidence ?? 0);
                  classificationMethod = `gemini_${sourceKind}`;
                  inputTokens = aiResult.usage?.total_input_tokens ?? 0;
                  job.filesClassifiedByAi++;
                  log(`  ✓ [${itemIndex + 1}/${totalFiles}] ${item.documentLabel} -> ${categoryGroup} / ${documentType} (${Math.round(confidence * 100)}%, ${classificationMethod}, ${inputTokens} tok)`);
                };

                if (isMetadataBroken) {
                  categoryGroup = BROKEN_FILE_LABEL;
                  documentType = BROKEN_FILE_LABEL;
                  confidence = 1;
                  classificationMethod = 'metadata_rule';
                  job.filesClassifiedByRule++;
                } else if (classificationMode === 'ai_all' && client) {
                  await inspectWithGemini();
                } else {
                  const ruleMatch = classifyReraByFilename(item.documentLabel, {
                    contentType: item.contentType,
                    fileSizeBytes: item.fileSizeBytes,
                    source: item.source,
                    imageType: item.imageType,
                  });
                  if (ruleMatch) {
                    categoryGroup = ruleMatch.categoryGroup;
                    documentType = ruleMatch.documentType;
                    confidence = ruleMatch.confidence;
                    classificationMethod = ruleMatch.method;
                    job.filesClassifiedByRule++;
                  } else if (classificationMode === 'hybrid' && client) {
                    await inspectWithGemini();
                  } else {
                    categoryGroup = 'Other Document';
                    documentType = 'Other Document';
                    confidence = 0;
                    classificationMethod = 'unclassified_no_ai';
                  }
                }

                const row = {
                  projectId: item.projectId,
                  projectName: item.projectName,
                  tier: item.tier,
                  hasPolygon: resolvedHasPolygon,
                  documentId: item.documentId,
                  documentLabel: item.documentLabel,
                  categoryGroup,
                  documentType,
                  fileSize: resolvedFileSize,
                  fileSizeBytes: resolvedFileBytes,
                  contentType: item.contentType,
                  source: item.source,
                  confidence,
                  classificationMethod,
                  inputTokens,
                  fileUrl: `/v1/rera/files/${encodeURIComponent(item.documentId)}`,
                  status: 'ok',
                  error: '',
                };

                completedKeys.add(key);
                job.totalInputTokens += inputTokens;
                job.filesProcessed++;
                job.results.push(row);
                await queueCsvRow(row);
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

                job.filesFailed++;
                job.filesProcessed++;
                logError(`  ✗ [${itemIndex + 1}/${totalFiles}] ${item.documentLabel} (${item.documentId}) — ${details.message}`);
                await queueCsvRow({
                  projectId: item.projectId,
                  projectName: item.projectName,
                  tier: item.tier,
                  hasPolygon: resolvedHasPolygon,
                  documentId: item.documentId,
                  documentLabel: item.documentLabel,
                  categoryGroup: '',
                  documentType: '',
                  fileSize: item.fileSize || formatFileSize(item.fileSizeBytes),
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
      const summary = computeReraCategorySummary(job);
      log(
        `Finished (${job.status}): ${job.projectsCompleted}/${job.projectsTotal} projects | `
        + `files=${job.filesProcessed} (rules=${job.filesClassifiedByRule}, ai=${job.filesClassifiedByAi}, resumed=${job.filesSkippedCached}, failed=${job.filesFailed}) | `
        + `tokens=${job.totalInputTokens} | CSV=${job.csvPath}`,
      );
      log(`Group counts: ${JSON.stringify(summary.groupCounts)}`);
    } catch (error) {
      await appendChain.catch(() => {});
      const details = extractErrorDetails(error);
      job.status = job.cancelled ? 'cancelled' : 'failed';
      job.error = job.cancelled ? null : details.message;
      job.finishedAt = Date.now();
      logError(`Gruha RERA analysis failed: ${details.message}`);
    }
  }

  return {
    reportsDir,
    start({
      maxProjects,
      offset = 0,
      tiers = POLYGON_TIERS,
      resumeCsvPath = null,
      onlyWithPolygon = false,
      useAiFallback = true,
      classificationMode,
      inputProjects = null,
    } = {}) {
      prune();
      const resolvedMode = classificationMode
        ?? (useAiFallback === false ? 'rules_only' : 'ai_all');
      const id = randomUUID();
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const defaultFileName = `rera-files-${timestamp}-${id.slice(0, 8)}.csv`;
      const csvPath = resumeCsvPath ? path.resolve(resumeCsvPath) : path.join(reportsDir, defaultFileName);
      const csvFileName = path.basename(csvPath);

      const job = {
        id,
        status: 'running',
        classificationMode: resolvedMode,
        onlyWithPolygon: Boolean(onlyWithPolygon),
        projectsTotal: 0,
        projectsCompleted: 0,
        projectsSkippedCached: 0,
        projectsSkippedNoPolygon: 0,
        projectsFailed: 0,
        currentProjectId: null,
        currentProjectName: null,
        filesDiscovered: 0,
        filesProcessed: 0,
        filesSkippedCached: 0,
        filesClassifiedByRule: 0,
        filesClassifiedByAi: 0,
        filesFailed: 0,
        totalInputTokens: 0,
        noReraProjectIds: new Set(),
        skippedNoPolygonProjectIds: new Set(),
        csvFileName,
        csvPath,
        resumedFromCsv: Boolean(resumeCsvPath),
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
        tiers,
        resumeCsvPath,
        inputProjects,
        onlyWithPolygon: job.onlyWithPolygon,
        classificationMode: job.classificationMode,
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
    async getFile(documentId) {
      const entry = fileRegistry.get(documentId);
      if (!entry) return null;
      return downloadProtectedFile({ ...entry, documentId }, resolveLiveCookie(cookie));
    },
  };
}
