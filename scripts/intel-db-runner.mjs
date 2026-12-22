import 'dotenv/config';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { createDecisionClient } from '../src/decisions.js';
import {
  createDeepSeekJsonCaller,
  createOpenAiJsonCaller,
  createProjectIntelAnalyzer,
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_DEEPSEEK_INTEL_MODEL,
  DEFAULT_INTEL_MODEL,
  INTEL_DOMAINS,
  INTEL_PROVIDERS,
  resolveIntelReasoningConfig,
} from '../src/project-intel-analyzer.js';
import { getS3ConfigFromEnv } from '../src/s3-client.js';

function parseArgs(argv) {
  const args = {
    dbExport: './reports/rera-db-export.csv',
    listing: './.cache/gruha-listing-beta.app.gruha.ai-gold_silver_copper.json',
    resume: '',
    resumeDocs: false,
    mode: 'standard',
    tiers: ['gold', 'silver', 'copper'],
    domains: INTEL_DOMAINS,
    limit: 1,
    offset: 0,
    all: false,
    projectIds: [],
    maxPlans: null,
    maxDocs: null,
    maxPagesPerDoc: null,
    maxImages: null,
    apiKeyEnv: '',
    provider: '',
    model: '',
    cookie: process.env.GRUHA_SESSION_COOKIE,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db-export' && argv[i + 1]) args.dbExport = argv[++i];
    else if (a === '--listing' && argv[i + 1]) args.listing = argv[++i];
    else if (a === '--resume' && argv[i + 1]) args.resume = argv[++i];
    else if (a === '--resume-docs') args.resumeDocs = true;
    else if (a === '--deep') args.mode = 'deep';
    else if (a === '--plans-only') args.mode = 'plans_only';
    else if (a === '--mode' && argv[i + 1]) args.mode = argv[++i].trim().toLowerCase();
    else if (a === '--tiers' && argv[i + 1]) {
      args.tiers = argv[++i].split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--domains' && argv[i + 1]) {
      const requested = argv[++i]
        .split(',')
        .map((d) => d.trim().toLowerCase())
        .map((d) => {
          if (d === 'vaastu' || d === 'floorplan' || d === 'plans') return 'floor_plan';
          if (d === 'noc' || d === 'legal' || d === 'rera') return 'noc_legal';
          return d;
        })
        .filter((d) => INTEL_DOMAINS.includes(d));
      if (!requested.length) throw new Error(`Invalid --domains. Expected subset of: ${INTEL_DOMAINS.join(', ')}`);
      args.domains = [...new Set(requested)];
    } else if (a === '--project-ids' && argv[i + 1]) {
      args.projectIds = argv[++i].split(',').map((id) => id.trim()).filter(Boolean);
    } else if (a === '--limit' && argv[i + 1]) args.limit = Number(argv[++i]);
    else if (a === '--all') { args.all = true; args.limit = null; }
    else if (a === '--offset' && argv[i + 1]) args.offset = Number(argv[++i]);
    else if (a === '--max-plans' && argv[i + 1]) args.maxPlans = Number(argv[++i]);
    else if (a === '--max-docs' && argv[i + 1]) args.maxDocs = Number(argv[++i]);
    else if (a === '--max-pages-per-doc' && argv[i + 1]) args.maxPagesPerDoc = Number(argv[++i]);
    else if (a === '--max-images' && argv[i + 1]) args.maxImages = Number(argv[++i]);
    else if (a === '--api-key-env' && argv[i + 1]) args.apiKeyEnv = argv[++i].trim();
    else if (a === '--provider' && argv[i + 1]) args.provider = argv[++i].trim().toLowerCase();
    else if (a === '--model' && argv[i + 1]) args.model = argv[++i].trim();
    else if (a === '--cookie' && argv[i + 1]) args.cookie = argv[++i];
    else throw new Error(`Unknown flag or missing value: ${a}`);
  }

  if (!['standard', 'deep', 'plans_only'].includes(args.mode)) {
    throw new Error('Invalid --mode: expected standard, deep, or plans_only');
  }
  const isDeep = args.mode === 'deep' || args.mode === 'plans_only';
  if (args.maxPlans === null) args.maxPlans = isDeep ? 50 : 3;
  if (args.maxDocs === null) args.maxDocs = isDeep ? 200 : 8;
  if (args.maxImages === null) args.maxImages = isDeep ? 60 : 0;

  for (const [key, min, max] of [
    ['limit', 1, Number.MAX_SAFE_INTEGER],
    ['offset', 0, Number.MAX_SAFE_INTEGER],
    ['maxPlans', 0, isDeep ? 50 : 10],
    ['maxDocs', 0, isDeep ? 200 : 25],
    ['maxPagesPerDoc', 1, 500],
    ['maxImages', 0, 100],
  ]) {
    if (args[key] !== null && (!Number.isSafeInteger(args[key]) || args[key] < min || args[key] > max)) {
      throw new Error(`Invalid --${key}: expected an integer between ${min} and ${max}`);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbExportPath = path.resolve(process.cwd(), args.dbExport);
  const listingPath = path.resolve(process.cwd(), args.listing);
  const resumeCsv = args.resume ? path.resolve(process.cwd(), args.resume) : null;

  if (!existsSync(dbExportPath)) {
    throw new Error(`DB export CSV not found: ${dbExportPath}`);
  }

  const s3Config = getS3ConfigFromEnv();
  if (!s3Config) {
    throw new Error('Missing S3_BUCKET / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in .env');
  }

  if (args.provider && !INTEL_PROVIDERS.includes(args.provider)) {
    throw new Error(`Invalid --provider: expected one of ${INTEL_PROVIDERS.join(', ')}`);
  }

  let intelCfg;
  if (args.apiKeyEnv) {
    const customKey = process.env[args.apiKeyEnv]?.trim();
    if (!customKey) {
      throw new Error(`Missing ${args.apiKeyEnv} in .env (GEMINI_API_KEY is reserved for Decisions only)`);
    }
    const isDeepSeek = args.provider === 'deepseek' || /DEEPSEEK/i.test(args.apiKeyEnv);
    const isOpenAi = !isDeepSeek && (args.provider === 'openai' || /OPENAI/i.test(args.apiKeyEnv) || customKey.startsWith('sk-'));
    intelCfg = isDeepSeek
      ? {
          provider: 'deepseek',
          apiKey: customKey,
          baseUrl: process.env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL,
          model: args.model || process.env.DEEPSEEK_INTEL_MODEL?.trim() || DEFAULT_DEEPSEEK_INTEL_MODEL,
          reasoningEffort: '',
        }
      : {
          provider: isOpenAi ? 'openai' : 'gemini',
          apiKey: customKey,
          baseUrl: process.env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1',
          model: args.model || (isOpenAi ? (process.env.OPENAI_INTEL_MODEL?.trim() || 'gpt-6.2-astra') : DEFAULT_INTEL_MODEL),
          reasoningEffort: process.env.OPENAI_REASONING_EFFORT?.trim() || '',
        };
  } else {
    intelCfg = resolveIntelReasoningConfig(process.env, { providerOverride: args.provider, modelOverride: args.model });
  }
  if (!intelCfg) {
    throw new Error('Set DEEPSEEK_API_KEY, OPENAI_API_KEY, or GEMINI_INTEL_API_KEY — or pass --provider gemini_decisions --model gemini-4-carbon (or gemini-4-hydrogen) to use GEMINI_API_KEY');
  }

  const liveDecisionClient = process.env.GEMINI_API_KEY?.trim() ? createDecisionClient(process.env.GEMINI_API_KEY.trim()) : null;
  const analyzer = intelCfg.provider === 'deepseek'
    ? createProjectIntelAnalyzer({
        geminiCaller: createDeepSeekJsonCaller({
          apiKey: intelCfg.apiKey,
          baseUrl: intelCfg.baseUrl,
          model: intelCfg.model,
        }),
        decisionClient: liveDecisionClient,
        intelModel: intelCfg.model,
        s3Config,
        cookie: args.cookie,
      })
    : intelCfg.provider === 'openai'
      ? createProjectIntelAnalyzer({
          geminiCaller: createOpenAiJsonCaller({
            apiKey: intelCfg.apiKey,
            baseUrl: intelCfg.baseUrl,
            model: intelCfg.model,
            reasoningEffort: intelCfg.reasoningEffort,
          }),
          decisionClient: liveDecisionClient,
          intelModel: intelCfg.model,
          s3Config,
          cookie: args.cookie,
        })
      : createProjectIntelAnalyzer({
          client: new GoogleGenAI({ apiKey: intelCfg.apiKey }),
          decisionClient: liveDecisionClient,
          intelModel: intelCfg.model,
          s3Config,
          cookie: args.cookie,
        });

  console.log('=== Intel DB/S3 Runner (Phase 1 Multi-Agent Intelligence) ===');
  console.log(`Source:         DB export (${path.basename(dbExportPath)}) + direct S3`);
  console.log(`Mode:           ${args.mode}${args.mode === 'plans_only' ? ' (all master & floor plans only; brochures & non-plans skipped)' : args.mode === 'deep' ? ' (all docs, all pages, all plans, images & synthesis)' : ''}`);
  console.log(`Provider:       ${intelCfg.provider} (configured)`);
  console.log(`Model:          ${intelCfg.model}`);
  console.log(`Domains:        ${args.domains.join(', ')}`);
  console.log(`Tiers:          ${args.tiers.join(', ')}`);
  if (args.projectIds.length) {
    console.log(`Project IDs:    ${args.projectIds.join(', ')}`);
  } else {
    console.log(`Scope:          limit=${args.limit ?? 'all'}, offset=${args.offset}`);
  }
  console.log(`Caps:           plans=${args.maxPlans}, docs=${args.maxDocs}, pages/doc=${args.maxPagesPerDoc ?? 'all'}, images=${args.maxImages}`);
  if (resumeCsv) {
    console.log(`Resume CSV:     ${resumeCsv} (resumeDocs=${args.resumeDocs})`);
  }

  const started = analyzer.start({
    mode: args.mode,
    source: 'db_s3',
    dbExportPath,
    listingPath,
    resumeIncomplete: args.resumeDocs,
    tiers: args.tiers,
    domains: args.domains,
    maxProjects: args.all ? null : args.limit,
    offset: args.offset,
    maxPlansPerProject: args.maxPlans,
    maxDocsPerProject: args.maxDocs,
    maxPagesPerDoc: args.maxPagesPerDoc,
    maxProjectImages: args.maxImages,
    resumeCsv,
    projectIds: args.projectIds.length ? args.projectIds : null,
  });

  let stopRequested = false;
  process.on('SIGINT', () => {
    if (!stopRequested) {
      stopRequested = true;
      console.log('\n[intel-db] SIGINT received — stopping after current batch and saving CSV...');
      analyzer.cancel(started.id);
    }
  });

  await analyzer.waitFor(started.id);
  const finalJob = analyzer.get(started.id);
  const s = finalJob.stats;

  console.log('\n=== Intel DB/S3 Run Summary ===');
  console.log(`Status:            ${finalJob.status}${finalJob.error ? ` (${finalJob.error})` : ''}`);
  console.log(`Master CSV:        reports/${finalJob.csvPath}`);
  console.log(`Project Rollup:    reports/${finalJob.summaryCsvPath}`);
  console.log(`Projects done:     ${finalJob.projectsCompleted}/${finalJob.totalProjects} (resumed: ${finalJob.projectsResumed})`);
  console.log(`Total insights:    ${s.totalFacts} (RISK=${s.riskCount}, WATCH=${s.watchCount}, GOOD=${s.goodCount}, INFO=${s.infoCount}, MISSING=${s.missingCount})`);
  console.log(`Proof crops:       ${s.proofCropsCount}`);
  if (finalJob.pagesTotal > 0) console.log(`PDF pages read:    ${finalJob.pagesCompleted}/${finalJob.pagesTotal}`);
  const r = finalJob.tokenUsage?.reasoning;
  const d = finalJob.tokenUsage?.decisions;
  const combinedTotal = finalJob.tokenUsage?.totalTokens ?? ((finalJob.totalInputTokens || 0) + (finalJob.totalOutputTokens || 0));
  const fmtByModel = (byModel = {}) => Object.entries(byModel).map(([m, u]) => `${m}: ${u.totalTokens.toLocaleString()}`).join(', ');
  console.log('--- Token Usage Breakdown ---');
  if (r) {
    console.log(`Reasoning models:  ${r.totalTokens.toLocaleString()} total (${r.inputTokens.toLocaleString()} in, ${r.outputTokens.toLocaleString()} out, ${r.reasoningTokens.toLocaleString()} thinking, ${r.calls} calls)${fmtByModel(r.byModel) ? ` [${fmtByModel(r.byModel)}]` : ''}`);
  } else {
    console.log(`Reasoning models:  ${finalJob.totalInputTokens.toLocaleString()} in, ${finalJob.totalOutputTokens.toLocaleString()} out`);
  }
  if (d) {
    const cachedFiles = [finalJob.cachedDecisionsFiles?.floorPlanCsv, finalJob.cachedDecisionsFiles?.reraCsv].filter(Boolean);
    const dNote = fmtByModel(d.byModel)
      ? ` [${fmtByModel(d.byModel)}]`
      : cachedFiles.length
        ? ` [0 live calls — reused cached CSV: ${cachedFiles.join(', ')}]`
        : ' [0 live calls — no cached Decisions CSVs in reports/]';
    console.log(`Decisions models:  ${d.totalTokens.toLocaleString()} total (${d.inputTokens.toLocaleString()} in, ${d.outputTokens.toLocaleString()} out, ${d.calls} calls)${dNote}`);
  }
  console.log(`Combined total:    ${combinedTotal.toLocaleString()} tokens`);
  console.log(`By Specialist:     ${JSON.stringify(s.byAgent)}`);
  console.log(`By Domain:         ${JSON.stringify(s.byDomain)}`);
  if (finalJob.warnings?.length) console.log(`Warnings:          ${finalJob.warnings.length}`);
  if (finalJob.status === 'failed') process.exitCode = 1;
}

main().catch((err) => {
  console.error('[intel-db] Fatal error:', err?.message || err);
  process.exitCode = 1;
});
