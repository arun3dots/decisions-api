import 'dotenv/config';
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { existsSync } from 'node:fs';
import { GoogleGenAI } from '@google/genai';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAnalysisManager, formatAnalysisCsv } from './analysis.js';
import { analyzeFloorPlan, createDecisionClient } from './decisions.js';
import { createCatalog } from './catalog.js';
import { createGruhaCatalog } from './gruha-catalog.js';
import { createProjectsAnalyzer, formatProjectAnalysisCsv, listProjectReportCsvs, POLYGON_TIERS, TIERS } from './gruha-projects-analyzer.js';
import { createReraAnalyzer, formatReraAnalysisCsv, listReraReportCsvs, RERA_CLASSIFICATION_MODES } from './gruha-rera-analyzer.js';
import { createLocalCatalog } from './local-catalog.js';
import { createSearchManager } from './search.js';
import { InputError, validateImage } from './validation.js';
import { createDeepSeekJsonCaller, createOpenAiJsonCaller, createProjectIntelAnalyzer, DEFAULT_INTEL_MODEL, getAvailableIntelProviders, INTEL_DOMAINS, INTEL_MODES, INTEL_PROVIDERS, INTEL_SOURCES, listIntelReportCsvs, resolveIntelReasoningConfig } from './project-intel-analyzer.js';
import { getS3ConfigFromEnv } from './s3-client.js';

const MAX_BODY_BYTES = 14 * 1024 * 1024;
const STATIC_FILES = new Map([
  ['/', ['../public/index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['../public/app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['../public/app.js', 'text/javascript; charset=utf-8']],
]);

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function parsePagination(url) {
  const pageValue = url.searchParams.get('page');
  const pageSizeValue = url.searchParams.get('pageSize');
  if (pageValue === null && pageSizeValue === null) return null;

  const page = pageValue === null ? 1 : Number(pageValue);
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new InputError('page must be a positive integer');
  }
  const pageSize = pageSizeValue === null ? 24 : Number(pageSizeValue);
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200) {
    throw new InputError('pageSize must be an integer between 1 and 200');
  }
  return { page, pageSize };
}

function parseJobQuery(url) {
  const sinceValue = url.searchParams.get('since');
  const since = sinceValue === null ? undefined : Number(sinceValue);
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) {
    throw new InputError('since must be a non-negative integer');
  }
  const pagination = parsePagination(url);
  if (since !== undefined && pagination !== null) {
    throw new InputError('Cannot combine since with page or pageSize');
  }
  return { since, pagination };
}

function paginateJob(job, { page, pageSize }) {
  const totalItems = job.results.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const start = (page - 1) * pageSize;
  return {
    ...job,
    results: job.results.slice(start, start + pageSize),
    pagination: {
      page,
      pageSize,
      totalItems,
      totalPages,
      hasPrev: page > 1,
      hasNext: page < totalPages,
    },
  };
}

async function readJson(request) {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new InputError('Content-Type must be application/json');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      const error = new InputError('Request body exceeds the 14 MiB limit');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InputError('Request body must contain valid JSON');
  }
}

async function readOptionalJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      const error = new InputError('Request body exceeds the 14 MiB limit');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (length === 0) return {};
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new InputError('Content-Type must be application/json');
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InputError('Request body must contain valid JSON');
  }
}

function resolveDefaultCatalog() {
  if (process.env.LOCAL_PLANS_DIRS || process.env.LOCAL_PLANS_DIR) return createLocalCatalog();
  if (process.env.FLOOR_PLANS_API_URL) return createCatalog();
  return createGruhaCatalog();
}

export function createServer({ apiKey = process.env.GEMINI_API_KEY, intelApiKey = undefined, client, catalog = resolveDefaultCatalog(), searchManager, analysisManager, projectsAnalyzer, reraAnalyzer, intelAnalyzer, reportsDir = resolve(process.cwd(), 'reports') } = {}) {
  const getIntelConfig = (providerOverride = '', modelOverride = '') => {
    if (intelApiKey !== undefined) {
      if (providerOverride && providerOverride !== 'gemini') return null;
      return intelApiKey
        ? { provider: 'gemini', apiKey: intelApiKey, baseUrl: '', model: modelOverride || DEFAULT_INTEL_MODEL, reasoningEffort: '' }
        : null;
    }
    if (apiKey === '') return null;
    return resolveIntelReasoningConfig(process.env, { providerOverride, modelOverride });
  };
  const getIntelProviders = () => {
    if (intelApiKey !== undefined) {
      return {
        deepseek: { configured: false, defaultModel: 'deepseek-flash' },
        openai: { configured: false, defaultModel: 'gpt-6.2-astra' },
        gemini: { configured: Boolean(intelApiKey), defaultModel: DEFAULT_INTEL_MODEL },
        gemini_decisions: { configured: false, defaultModel: DEFAULT_INTEL_MODEL },
      };
    }
    if (apiKey === '') {
      return {
        deepseek: { configured: false, defaultModel: 'deepseek-flash' },
        openai: { configured: false, defaultModel: 'gpt-6.2-astra' },
        gemini: { configured: false, defaultModel: DEFAULT_INTEL_MODEL },
        gemini_decisions: { configured: false, defaultModel: DEFAULT_INTEL_MODEL },
      };
    }
    return getAvailableIntelProviders(process.env);
  };
  let manager = searchManager;
  let auditManager = analysisManager;
  let projectAuditManager = projectsAnalyzer;
  let reraAuditManager = reraAnalyzer;
  let intelManager = intelAnalyzer;
  const intelManagersByModel = new Map();
  const findIntelManagerForJob = (id) => {
    if (intelManager?.get(id)) return intelManager;
    for (const mgr of intelManagersByModel.values()) {
      if (mgr.get(id)) return mgr;
    }
    return null;
  };
  const decisionClient = () => client ?? createDecisionClient(apiKey);
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname.startsWith('/v1/intel/')) {
      try {
        if (request.method === 'GET' && url.pathname === '/v1/intel/config') {
          const cfg = getIntelConfig();
          const providers = getIntelProviders();
          const anyConfigured = Boolean(cfg || intelAnalyzer || providers.gemini_decisions?.configured);
          return sendJson(response, 200, {
            hasIntelApiKey: Boolean(cfg || intelAnalyzer),
            anyProviderConfigured: anyConfigured,
            usingDedicatedIntelKey: Boolean(cfg),
            provider: cfg?.provider || (intelAnalyzer ? 'custom' : null),
            defaultModel: cfg?.model || DEFAULT_INTEL_MODEL,
            providers,
            s3Configured: Boolean(getS3ConfigFromEnv()),
            dbExportAvailable: existsSync(join(reportsDir, 'rera-db-export.csv')),
            sources: INTEL_SOURCES,
            modes: INTEL_MODES,
          });
        }
        if (request.method === 'GET' && url.pathname === '/v1/intel/reports') {
          return sendJson(response, 200, { reports: await listIntelReportCsvs(intelManager?.reportsDir ?? reportsDir) });
        }
        const proofMatch = url.pathname.match(/^\/v1\/intel\/proofs\/([^/]+)\/([^/]+)$/);
        if (request.method === 'GET' && proofMatch) {
          let projectId, fileName;
          try { projectId = decodeURIComponent(proofMatch[1]); fileName = decodeURIComponent(proofMatch[2]); }
          catch { throw new InputError('Invalid proof path'); }
          if ([projectId, fileName].some((part) => part.includes('..') || /[\\/]/.test(part))) throw new InputError('Invalid proof path');
          const resolver = intelManager ?? createProjectIntelAnalyzer({ reportsDir, verbose: false });
          const file = resolver.getProofFilePath(projectId, fileName);
          if (!file) return sendJson(response, 404, { error: 'Proof not found' });
          const stream = createReadStream(file);
          stream.on('error', () => {
            if (!response.headersSent) sendJson(response, 404, { error: 'Proof not found' });
            else response.destroy();
          });
          stream.on('open', () => {
            response.writeHead(200, { 'content-type': /\.png$/i.test(file) ? 'image/png' : 'image/jpeg', 'cache-control': 'private, max-age=300' });
            stream.pipe(response);
          });
          return;
        }
        if (request.method === 'POST' && url.pathname === '/v1/intel/analyze') {
          const body = await readOptionalJson(request);
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('Expected an object');
          if (body.mode !== undefined && (typeof body.mode !== 'string' || !INTEL_MODES.includes(body.mode))) {
            throw new InputError(`mode must be one of: ${INTEL_MODES.join(', ')}`);
          }
          if (body.source !== undefined && (typeof body.source !== 'string' || !INTEL_SOURCES.includes(body.source))) {
            throw new InputError(`source must be one of: ${INTEL_SOURCES.join(', ')}`);
          }
          if (body.dbExportCsv !== undefined && (typeof body.dbExportCsv !== 'string' || body.dbExportCsv.includes('..') || !/^[A-Za-z0-9._-]+\.csv$/.test(body.dbExportCsv))) {
            throw new InputError('dbExportCsv must be a plain .csv filename in the reports directory');
          }
          if (body.resumeIncomplete !== undefined && typeof body.resumeIncomplete !== 'boolean') {
            throw new InputError('resumeIncomplete must be a boolean');
          }
          if (body.provider !== undefined && body.provider !== '' && (typeof body.provider !== 'string' || !INTEL_PROVIDERS.includes(body.provider))) {
            throw new InputError(`provider must be one of: ${INTEL_PROVIDERS.join(', ')}`);
          }
          if (body.intelModel !== undefined && (typeof body.intelModel !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(body.intelModel))) {
            throw new InputError('intelModel must be a valid model identifier');
          }
          const isDeep = body.mode === 'deep' || body.mode === 'plans_only';
          for (const [key, min, max] of [
            ['maxProjects', 1, Number.MAX_SAFE_INTEGER],
            ['offset', 0, Number.MAX_SAFE_INTEGER],
            ['maxPlansPerProject', 0, isDeep ? 50 : 10],
            ['maxDocsPerProject', 0, isDeep ? 200 : 25],
            ['maxPagesPerDoc', 1, 500],
            ['maxProjectImages', 0, 100],
          ]) {
            if (body[key] !== undefined && body[key] !== null && (!Number.isSafeInteger(body[key]) || body[key] < min || body[key] > max)) {
              throw new InputError(`${key} must be an integer between ${min} and ${max}`);
            }
          }
          for (const [key, allowed] of [['tiers', TIERS], ['domains', INTEL_DOMAINS]]) {
            if (body[key] !== undefined && (!Array.isArray(body[key]) || !body[key].length || body[key].some((v) => !allowed.includes(v)))) throw new InputError(`${key} must contain any of: ${allowed.join(', ')}`);
          }
          if (body.resumeCsv !== undefined && (typeof body.resumeCsv !== 'string' || body.resumeCsv.includes('..') || !/^[A-Za-z0-9._-]+\.csv$/.test(body.resumeCsv))) throw new InputError('resumeCsv must be a plain .csv filename');
          if (body.projectIds !== undefined && (!Array.isArray(body.projectIds) || !body.projectIds.length || body.projectIds.some((id) => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))) throw new InputError('projectIds must be a non-empty array of UUID strings');
          const intelCfg = getIntelConfig(body.provider || '', body.intelModel || '');
          if (!intelCfg && !intelAnalyzer) {
            const msg = body.provider
              ? `Selected reasoning provider "${body.provider}" is not configured in .env`
              : 'Reasoning API key is not configured (set DEEPSEEK_API_KEY, OPENAI_API_KEY, or GEMINI_INTEL_API_KEY; or explicitly select provider "gemini_decisions" to use GEMINI_API_KEY)';
            return sendJson(response, 503, { error: msg });
          }

          const requestedModel = intelCfg?.model || body.intelModel || DEFAULT_INTEL_MODEL;
          const managerCacheKey = `${intelCfg?.provider || 'custom'}:${requestedModel}`;
          let targetManager = intelAnalyzer;
          if (!targetManager) {
            if (!intelManagersByModel.has(managerCacheKey)) {
              const liveDecisionClient = (apiKey || client) ? decisionClient() : null;
              const analyzerOpts = intelCfg.provider === 'deepseek'
                ? {
                    geminiCaller: createDeepSeekJsonCaller({
                      apiKey: intelCfg.apiKey,
                      baseUrl: intelCfg.baseUrl,
                      model: requestedModel,
                    }),
                    decisionClient: liveDecisionClient,
                    intelModel: requestedModel,
                    reportsDir,
                  }
                : intelCfg.provider === 'openai'
                  ? {
                      geminiCaller: createOpenAiJsonCaller({
                        apiKey: intelCfg.apiKey,
                        baseUrl: intelCfg.baseUrl,
                        model: requestedModel,
                        reasoningEffort: intelCfg.reasoningEffort,
                      }),
                      decisionClient: liveDecisionClient,
                      intelModel: requestedModel,
                      reportsDir,
                    }
                  : {
                      client: new GoogleGenAI({ apiKey: intelCfg.apiKey }),
                      decisionClient: liveDecisionClient,
                      intelModel: requestedModel,
                      reportsDir,
                    };
              intelManagersByModel.set(managerCacheKey, createProjectIntelAnalyzer(analyzerOpts));
            }
            targetManager = intelManagersByModel.get(managerCacheKey);
            intelManager ??= targetManager;
          }

          const { mode, source, dbExportCsv, resumeIncomplete, maxProjects, offset, tiers, domains, maxPlansPerProject, maxDocsPerProject, maxPagesPerDoc, maxProjectImages, resumeCsv, projectIds } = body;
          const dbExportPath = source === 'db_s3' || dbExportCsv ? join(reportsDir, dbExportCsv || 'rera-db-export.csv') : null;
          return sendJson(
            response,
            202,
            targetManager.start({ mode, source, dbExportPath, resumeIncomplete, maxProjects, offset, tiers, domains, maxPlansPerProject, maxDocsPerProject, maxPagesPerDoc, maxProjectImages, resumeCsv, projectIds }),
          );
        }
        const match = url.pathname.match(/^\/v1\/intel\/analyze\/([0-9a-f-]+)$/i);
        if (match && ['GET', 'DELETE'].includes(request.method)) {
          const id = match[1];
          const jobMgr = findIntelManagerForJob(id);
          if (request.method === 'DELETE') {
            const job = jobMgr?.cancel(id);
            return sendJson(response, job ? 200 : 404, job ?? { error: 'Intelligence job not found' });
          }
          const { since, pagination } = parseJobQuery(url);
          const format = url.searchParams.get('format');
          const job = jobMgr?.get(id, pagination || format ? undefined : since);
          if (!job) return sendJson(response, 404, { error: 'Intelligence job not found' });
          if (['csv', 'summary_csv', 'json'].includes(format)) {
            const report = await jobMgr.getCsv(id, { summary: format === 'summary_csv' });
            const isJson = format === 'json';
            const fileName = isJson ? report.fileName.replace(/\.csv$/i, '.json') : report.fileName;
            response.writeHead(200, { 'content-type': isJson ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${fileName}"` });
            return response.end(isJson ? JSON.stringify(job, null, 2) : report.csv);
          }
          return sendJson(response, 200, pagination ? paginateJob(job, pagination) : job);
        }
        return sendJson(response, 404, { error: 'Not found' });
      } catch (error) {
        if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
        return sendJson(response, 500, { error: 'Intelligence request failed' });
      }
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      return sendJson(response, 200, { status: 'ok', configured: Boolean(apiKey || client), catalogConfigured: catalog.configured, catalogScope: catalog.scope ?? null });
    }
    if (request.method === 'GET' && STATIC_FILES.has(url.pathname)) {
      const [file, type] = STATIC_FILES.get(url.pathname);
      const content = await readFile(new URL(file, import.meta.url));
      response.writeHead(200, { 'content-type': type });
      return response.end(content);
    }
    if (request.method === 'GET' && url.pathname === '/v1/floor-plans') {
      if (!catalog.configured) return sendJson(response, 503, { error: 'FLOOR_PLANS_API_URL is not configured' });
      try {
        return sendJson(response, 200, await catalog.list(url.searchParams.get('pageToken')));
      } catch (error) {
        console.error('Could not load floor plans:', error);
        return sendJson(response, 502, { error: 'Could not load floor plans from the catalog API' });
      }
    }
    const imageMatch = url.pathname.match(/^\/v1\/floor-plans\/images\/([0-9a-f-]{36})$/);
    if (request.method === 'GET' && imageMatch && catalog.getImage) {
      try {
        const image = await catalog.getImage(imageMatch[1]);
        if (!image) return sendJson(response, 404, { error: 'Floor plan image not found' });
        response.writeHead(200, { 'content-type': image.mimeType, 'cache-control': 'private, max-age=300' });
        return response.end(image.bytes);
      } catch (error) {
        console.error('Could not load Gruha image:', error);
        return sendJson(response, 502, { error: 'Could not load floor plan image' });
      }
    }
    if (request.method === 'POST' && url.pathname === '/v1/floor-plans/search') {
      try {
        const body = await readJson(request);
        const query = typeof body?.query === 'string' ? body.query.trim() : '';
        if (typeof body?.query !== 'string' || !query || query.length > 500) {
          throw new InputError('query must be a non-empty string of at most 500 characters');
        }
        if (!catalog.configured) return sendJson(response, 503, { error: 'FLOOR_PLANS_API_URL is not configured' });
        if (!apiKey && !client && !searchManager) return sendJson(response, 503, { error: 'GEMINI_API_KEY is not configured' });
        manager ??= createSearchManager({ catalog, client: decisionClient() });
        return sendJson(response, 202, manager.start(query));
      } catch (error) {
        if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
        console.error('Could not start search:', error);
        return sendJson(response, 500, { error: 'Could not start search' });
      }
    }
    const jobMatch = url.pathname.match(/^\/v1\/floor-plans\/search\/([0-9a-f-]+)$/);
    if (jobMatch && (request.method === 'GET' || request.method === 'DELETE')) {
      if (request.method === 'DELETE') {
        const job = manager?.cancel(jobMatch[1]);
        return job ? sendJson(response, 200, job) : sendJson(response, 404, { error: 'Search job not found' });
      }
      try {
        const { since, pagination } = parseJobQuery(url);
        const job = manager?.get(jobMatch[1], pagination ? undefined : since);
        if (!job) return sendJson(response, 404, { error: 'Search job not found' });
        return sendJson(response, 200, pagination ? paginateJob(job, pagination) : job);
      } catch (error) {
        if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
        throw error;
      }
    }
    if (request.method === 'POST' && url.pathname === '/v1/floor-plans/analyze-catalog') {
      try {
        const body = await readOptionalJson(request);
        let maxItems;
        if (body?.maxItems !== undefined) {
          if (!Number.isSafeInteger(body.maxItems) || body.maxItems <= 0) {
            throw new InputError('maxItems must be a positive integer');
          }
          maxItems = body.maxItems;
        }
        if (!catalog.configured) return sendJson(response, 503, { error: 'Catalog is not configured' });
        if (!apiKey && !client && !analysisManager) return sendJson(response, 503, { error: 'GEMINI_API_KEY is not configured' });
        auditManager ??= createAnalysisManager({ catalog, client: decisionClient() });
        return sendJson(response, 202, auditManager.start({ maxItems }));
      } catch (error) {
        if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
        console.error('Could not start catalog analysis:', error);
        return sendJson(response, 500, { error: 'Could not start catalog analysis' });
      }
    }
    const auditMatch = url.pathname.match(/^\/v1\/floor-plans\/analyze-catalog\/([0-9a-f-]+)$/);
    if (auditMatch && (request.method === 'GET' || request.method === 'DELETE')) {
      if (request.method === 'DELETE') {
        const job = auditManager?.cancel(auditMatch[1]);
        return job ? sendJson(response, 200, job) : sendJson(response, 404, { error: 'Analysis job not found' });
      }
      const format = url.searchParams.get('format');
      if (format === 'csv' || format === 'json') {
        const job = auditManager?.get(auditMatch[1]);
        if (!job) return sendJson(response, 404, { error: 'Analysis job not found' });
        if (format === 'csv') {
          response.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="floor-plan-analysis-${auditMatch[1]}.csv"`,
          });
          return response.end(formatAnalysisCsv(job.results));
        }
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="floor-plan-analysis-${auditMatch[1]}.json"`,
        });
        return response.end(JSON.stringify(job, null, 2));
      }
      try {
        const { since, pagination } = parseJobQuery(url);
        const job = auditManager?.get(auditMatch[1], pagination ? undefined : since);
        if (!job) return sendJson(response, 404, { error: 'Analysis job not found' });
        return sendJson(response, 200, pagination ? paginateJob(job, pagination) : job);
      } catch (error) {
        if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
        throw error;
      }
    }
    if (request.method === 'GET' && url.pathname === '/v1/projects/reports') {
      try {
        const reportsDir = projectAuditManager?.reportsDir ?? resolve(process.cwd(), 'reports');
        return sendJson(response, 200, { reports: await listProjectReportCsvs(reportsDir) });
      } catch (error) {
        console.error('Could not list project reports:', error);
        return sendJson(response, 500, { error: 'Could not list project reports' });
      }
    }
    const projectImageMatch = url.pathname.match(/^\/v1\/projects\/images\/([0-9a-f-]{36})$/);
    if (request.method === 'GET' && projectImageMatch && projectAuditManager?.getImage) {
      try {
        const image = await projectAuditManager.getImage(projectImageMatch[1]);
        if (!image) return sendJson(response, 404, { error: 'Project image not found' });
        response.writeHead(200, { 'content-type': image.mimeType, 'cache-control': 'private, max-age=300' });
        return response.end(image.bytes);
      } catch (error) {
        console.error('Could not load project image:', error);
        return sendJson(response, 502, { error: 'Could not load project image' });
      }
    }
    const handleStartProjectsAnalysis = async (defaults = {}) => {
      try {
        const body = await readOptionalJson(request);
        let maxProjects;
        if (body?.maxProjects !== undefined && body?.maxProjects !== null) {
          if (!Number.isSafeInteger(body.maxProjects) || body.maxProjects <= 0) {
            throw new InputError('maxProjects must be a positive integer');
          }
          maxProjects = body.maxProjects;
        }
        let offset = 0;
        if (body?.offset !== undefined && body?.offset !== null) {
          if (!Number.isSafeInteger(body.offset) || body.offset < 0) {
            throw new InputError('offset must be a non-negative integer');
          }
          offset = body.offset;
        }
        let tiers = defaults.tiers;
        if (body?.tiers !== undefined) {
          if (!Array.isArray(body.tiers) || body.tiers.length === 0 || body.tiers.some((t) => typeof t !== 'string' || !TIERS.includes(t))) {
            throw new InputError(`tiers must be a non-empty array containing any of: ${TIERS.join(', ')}`);
          }
          tiers = body.tiers;
        }
        let onlyWithPolygon = Boolean(defaults.onlyWithPolygon);
        if (body?.onlyWithPolygon !== undefined && body?.onlyWithPolygon !== null) {
          if (typeof body.onlyWithPolygon !== 'boolean') {
            throw new InputError('onlyWithPolygon must be a boolean');
          }
          onlyWithPolygon = body.onlyWithPolygon;
        }
        let floorPlansOnly = Boolean(defaults.floorPlansOnly);
        if (body?.floorPlansOnly !== undefined && body?.floorPlansOnly !== null) {
          if (typeof body.floorPlansOnly !== 'boolean') {
            throw new InputError('floorPlansOnly must be a boolean');
          }
          floorPlansOnly = body.floorPlansOnly;
        }
        if (body?.resumeCsv !== undefined && body?.resumeCsv !== null && body?.resumeCsv !== '') {
          if (typeof body.resumeCsv !== 'string' || body.resumeCsv.includes('..') || !/^[A-Za-z0-9._-]+\.csv$/i.test(body.resumeCsv)) {
            throw new InputError('resumeCsv must be a plain .csv filename in the reports directory');
          }
        }
        if (!apiKey && !client && !projectsAnalyzer) return sendJson(response, 503, { error: 'GEMINI_API_KEY is not configured' });
        projectAuditManager ??= createProjectsAnalyzer({ client: decisionClient() });
        const reportsDir = projectAuditManager.reportsDir ?? resolve(process.cwd(), 'reports');
        const resumeCsvPath = body?.resumeCsv ? join(reportsDir, body.resumeCsv) : null;
        return sendJson(
          response,
          202,
          projectAuditManager.start({ maxProjects, offset, tiers, resumeCsvPath, onlyWithPolygon, floorPlansOnly }),
        );
      } catch (error) {
        if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
        console.error('Could not start projects analysis:', error);
        return sendJson(response, 500, { error: 'Could not start projects analysis' });
      }
    };
    if (request.method === 'POST' && url.pathname === '/v1/projects/analyze-all') {
      return handleStartProjectsAnalysis();
    }
    if (request.method === 'POST' && url.pathname === '/v1/projects/analyze-polygon-floor-plans') {
      return handleStartProjectsAnalysis({ onlyWithPolygon: true, floorPlansOnly: true, tiers: POLYGON_TIERS });
    }
    const handleJobGetOrDelete = (jobManager, jobId, notFoundMsg, formatCsvFn, defaultPrefix) => {
      if (request.method === 'DELETE') {
        const job = jobManager?.cancel(jobId);
        return job ? sendJson(response, 200, job) : sendJson(response, 404, { error: notFoundMsg });
      }
      const format = url.searchParams.get('format');
      if (format === 'csv' || format === 'json') {
        const job = jobManager?.get(jobId);
        if (!job) return sendJson(response, 404, { error: notFoundMsg });
        const baseCsvName = job.csvFileName || `${defaultPrefix}-${jobId}.csv`;
        if (format === 'csv') {
          const rows = jobManager.getCsvRows ? jobManager.getCsvRows(jobId) : job.results;
          response.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="${baseCsvName}"`,
          });
          return response.end(formatCsvFn(rows));
        }
        const jsonName = baseCsvName.replace(/\.csv$/i, '.json');
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="${jsonName}"`,
        });
        return response.end(JSON.stringify(job, null, 2));
      }
      try {
        const { since, pagination } = parseJobQuery(url);
        const job = jobManager?.get(jobId, pagination ? undefined : since);
        if (!job) return sendJson(response, 404, { error: notFoundMsg });
        return sendJson(response, 200, pagination ? paginateJob(job, pagination) : job);
      } catch (error) {
        if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
        throw error;
      }
    };
    const projectJobMatch = url.pathname.match(/^\/v1\/projects\/analyze-all\/([0-9a-f-]+)$/);
    if (projectJobMatch && (request.method === 'GET' || request.method === 'DELETE')) {
      return handleJobGetOrDelete(
        projectAuditManager,
        projectJobMatch[1],
        'Projects analysis job not found',
        formatProjectAnalysisCsv,
        'projects-analysis',
      );
    }
    if (request.method === 'GET' && url.pathname === '/v1/rera/reports') {
      try {
        const reportsDir = reraAuditManager?.reportsDir ?? resolve(process.cwd(), 'reports');
        return sendJson(response, 200, { reports: await listReraReportCsvs(reportsDir) });
      } catch (error) {
        console.error('Could not list RERA reports:', error);
        return sendJson(response, 500, { error: 'Could not list RERA reports' });
      }
    }
    const reraFileMatch = url.pathname.match(/^\/v1\/rera\/files\/([0-9a-f-]{36})$/);
    if (request.method === 'GET' && reraFileMatch && reraAuditManager?.getFile) {
      try {
        const file = await reraAuditManager.getFile(reraFileMatch[1]);
        if (!file) return sendJson(response, 404, { error: 'RERA file not found' });
        response.writeHead(200, {
          'content-type': file.mimeType,
          'content-disposition': `inline; filename="${file.fileName}"`,
          'cache-control': 'private, max-age=300',
        });
        return response.end(file.bytes);
      } catch (error) {
        console.error('Could not load RERA file:', error);
        return sendJson(response, 502, { error: 'Could not load RERA file' });
      }
    }
    if (request.method === 'POST' && url.pathname === '/v1/rera/analyze') {
      try {
        const body = await readOptionalJson(request);
        let maxProjects;
        if (body?.maxProjects !== undefined && body?.maxProjects !== null) {
          if (!Number.isSafeInteger(body.maxProjects) || body.maxProjects <= 0) {
            throw new InputError('maxProjects must be a positive integer');
          }
          maxProjects = body.maxProjects;
        }
        let offset = 0;
        if (body?.offset !== undefined && body?.offset !== null) {
          if (!Number.isSafeInteger(body.offset) || body.offset < 0) {
            throw new InputError('offset must be a non-negative integer');
          }
          offset = body.offset;
        }
        let tiers = POLYGON_TIERS;
        if (body?.tiers !== undefined) {
          if (!Array.isArray(body.tiers) || body.tiers.length === 0 || body.tiers.some((t) => typeof t !== 'string' || !TIERS.includes(t))) {
            throw new InputError(`tiers must be a non-empty array containing any of: ${TIERS.join(', ')}`);
          }
          tiers = body.tiers;
        }
        let onlyWithPolygon = false;
        if (body?.onlyWithPolygon !== undefined && body?.onlyWithPolygon !== null) {
          if (typeof body.onlyWithPolygon !== 'boolean') {
            throw new InputError('onlyWithPolygon must be a boolean');
          }
          onlyWithPolygon = body.onlyWithPolygon;
        }
        let useAiFallback = true;
        if (body?.useAiFallback !== undefined && body?.useAiFallback !== null) {
          if (typeof body.useAiFallback !== 'boolean') {
            throw new InputError('useAiFallback must be a boolean');
          }
          useAiFallback = body.useAiFallback;
        }
        let classificationMode;
        if (body?.classificationMode !== undefined && body?.classificationMode !== null) {
          if (typeof body.classificationMode !== 'string' || !RERA_CLASSIFICATION_MODES.includes(body.classificationMode)) {
            throw new InputError(`classificationMode must be one of: ${RERA_CLASSIFICATION_MODES.join(', ')}`);
          }
          classificationMode = body.classificationMode;
        } else {
          classificationMode = useAiFallback ? 'ai_all' : 'rules_only';
        }
        if (body?.resumeCsv !== undefined && body?.resumeCsv !== null && body?.resumeCsv !== '') {
          if (typeof body.resumeCsv !== 'string' || body.resumeCsv.includes('..') || !/^[A-Za-z0-9._-]+\.csv$/i.test(body.resumeCsv)) {
            throw new InputError('resumeCsv must be a plain .csv filename in the reports directory');
          }
        }
        const needsAiClient = classificationMode !== 'rules_only';
        if (needsAiClient && !apiKey && !client && !reraAnalyzer) {
          return sendJson(response, 503, { error: 'GEMINI_API_KEY is not configured' });
        }
        reraAuditManager ??= createReraAnalyzer({
          client: apiKey || client ? decisionClient() : null,
        });
        const reportsDir = reraAuditManager.reportsDir ?? resolve(process.cwd(), 'reports');
        const resumeCsvPath = body?.resumeCsv ? join(reportsDir, body.resumeCsv) : null;
        return sendJson(
          response,
          202,
          reraAuditManager.start({ maxProjects, offset, tiers, resumeCsvPath, onlyWithPolygon, classificationMode }),
        );
      } catch (error) {
        if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
        console.error('Could not start RERA files analysis:', error);
        return sendJson(response, 500, { error: 'Could not start RERA files analysis' });
      }
    }
    const reraJobMatch = url.pathname.match(/^\/v1\/rera\/analyze\/([0-9a-f-]+)$/);
    if (reraJobMatch && (request.method === 'GET' || request.method === 'DELETE')) {
      return handleJobGetOrDelete(
        reraAuditManager,
        reraJobMatch[1],
        'RERA analysis job not found',
        formatReraAnalysisCsv,
        'rera-files',
      );
    }
    if (request.method !== 'POST' || url.pathname !== '/v1/floor-plans/analyze') return sendJson(response, 404, { error: 'Not found' });
    try {
      const image = validateImage(await readJson(request));
      if (!apiKey && !client) return sendJson(response, 503, { error: 'GEMINI_API_KEY is not configured' });
      const result = await analyzeFloorPlan(decisionClient(), image);
      return sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof InputError) return sendJson(response, error.status ?? 400, { error: error.message });
      console.error('Floor plan analysis failed:', error);
      return sendJson(response, 502, { error: 'Floor plan analysis failed' });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? '127.0.0.1';
  createServer().listen(port, host, () => console.log(`Floor plan decisions service listening on http://${host}:${port}`));
}
