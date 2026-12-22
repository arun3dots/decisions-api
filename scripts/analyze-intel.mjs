import 'dotenv/config';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { createDecisionClient } from '../src/decisions.js';
import { POLYGON_TIERS } from '../src/gruha-projects-analyzer.js';
import {
  createDeepSeekJsonCaller,
  createOpenAiJsonCaller,
  createProjectIntelAnalyzer,
  DEFAULT_INTEL_MODEL,
  INTEL_DOMAINS,
  INTEL_PROVIDERS,
  resolveIntelReasoningConfig,
} from '../src/project-intel-analyzer.js';

function parseArgs(argv) {
  const options = {
    mode: 'standard',
    resume: null,
    input: null,
    projects: null,
    limit: 5,
    offset: 0,
    maxPlans: null,
    maxDocs: null,
    maxPagesPerDoc: null,
    maxImages: null,
    tiers: POLYGON_TIERS,
    domains: INTEL_DOMAINS,
    provider: '',
    model: '',
    cookie: process.env.GRUHA_SESSION_COOKIE,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--deep') options.mode = 'deep';
    else if (arg === '--plans-only') options.mode = 'plans_only';
    else if (arg === '--mode' && argv[i + 1]) options.mode = argv[++i].trim().toLowerCase();
    else if (arg === '--resume' && argv[i + 1]) options.resume = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--input' && argv[i + 1]) options.input = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--projects' && argv[i + 1]) {
      options.projects = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--limit' && argv[i + 1]) options.limit = Number(argv[++i]);
    else if (arg === '--all') options.limit = null;
    else if (arg === '--offset' && argv[i + 1]) options.offset = Number(argv[++i]);
    else if (arg === '--max-plans' && argv[i + 1]) options.maxPlans = Number(argv[++i]);
    else if (arg === '--max-docs' && argv[i + 1]) options.maxDocs = Number(argv[++i]);
    else if (arg === '--max-pages-per-doc' && argv[i + 1]) options.maxPagesPerDoc = Number(argv[++i]);
    else if (arg === '--max-images' && argv[i + 1]) options.maxImages = Number(argv[++i]);
    else if (arg === '--cookie' && argv[i + 1]) options.cookie = argv[++i];
    else if (arg === '--provider' && argv[i + 1]) options.provider = argv[++i].trim().toLowerCase();
    else if (arg === '--model' && argv[i + 1]) options.model = argv[++i].trim();
    else if (arg === '--tiers' && argv[i + 1]) {
      options.tiers = argv[++i]
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg === '--domains' && argv[i + 1]) {
      const requested = argv[++i]
        .split(',')
        .map((d) => d.trim().toLowerCase())
        .map((d) => {
          if (d === 'vaastu' || d === 'floorplan' || d === 'plans') return 'floor_plan';
          if (d === 'noc' || d === 'legal' || d === 'rera') return 'noc_legal';
          return d;
        })
        .filter((d) => INTEL_DOMAINS.includes(d));
      if (requested.length === 0) {
        throw new Error(`Invalid --domains. Expected subset of: ${INTEL_DOMAINS.join(', ')}`);
      }
      options.domains = [...new Set(requested)];
    } else throw new Error(`Unknown flag or missing value: ${arg}`);
  }
  if (!['standard', 'deep', 'plans_only'].includes(options.mode)) {
    throw new Error('Invalid --mode: expected standard, deep, or plans_only');
  }
  const isDeep = options.mode === 'deep' || options.mode === 'plans_only';
  if (options.maxPlans === null) options.maxPlans = isDeep ? 50 : 3;
  if (options.maxDocs === null) options.maxDocs = isDeep ? 200 : 8;
  if (options.maxImages === null) options.maxImages = isDeep ? 60 : 0;

  for (const [key, min, max] of [
    ['limit', 1, Number.MAX_SAFE_INTEGER],
    ['offset', 0, Number.MAX_SAFE_INTEGER],
    ['maxPlans', 0, isDeep ? 50 : 10],
    ['maxDocs', 0, isDeep ? 200 : 25],
    ['maxPagesPerDoc', 1, 500],
    ['maxImages', 0, 100],
  ]) {
    if (options[key] !== null && (!Number.isSafeInteger(options[key]) || options[key] < min || options[key] > max)) {
      throw new Error(`Invalid --${key}: expected an integer between ${min} and ${max}`);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.provider && !INTEL_PROVIDERS.includes(options.provider)) {
    throw new Error(`Invalid --provider: expected one of ${INTEL_PROVIDERS.join(', ')}`);
  }
  const needsReasoning = options.domains.some((d) => d === 'floor_plan' || d === 'noc_legal' || d === 'site');
  const intelCfg = needsReasoning ? resolveIntelReasoningConfig(process.env, { providerOverride: options.provider, modelOverride: options.model }) : null;

  if (needsReasoning && !intelCfg) {
    throw new Error('Set DEEPSEEK_API_KEY, OPENAI_API_KEY, or GEMINI_INTEL_API_KEY — or pass --provider gemini_decisions --model gemini-4-carbon (or gemini-4-hydrogen) to use GEMINI_API_KEY');
  }

  const liveDecisionClient = process.env.GEMINI_API_KEY?.trim() ? createDecisionClient(process.env.GEMINI_API_KEY.trim()) : null;
  const analyzer = intelCfg?.provider === 'deepseek'
    ? createProjectIntelAnalyzer({
        geminiCaller: createDeepSeekJsonCaller({
          apiKey: intelCfg.apiKey,
          baseUrl: intelCfg.baseUrl,
          model: intelCfg.model,
        }),
        decisionClient: liveDecisionClient,
        intelModel: intelCfg.model,
        cookie: options.cookie,
      })
    : intelCfg?.provider === 'openai'
      ? createProjectIntelAnalyzer({
          geminiCaller: createOpenAiJsonCaller({
            apiKey: intelCfg.apiKey,
            baseUrl: intelCfg.baseUrl,
            model: intelCfg.model,
            reasoningEffort: intelCfg.reasoningEffort,
          }),
          decisionClient: liveDecisionClient,
          intelModel: intelCfg.model,
          cookie: options.cookie,
        })
      : createProjectIntelAnalyzer({
          client: intelCfg ? new GoogleGenAI({ apiKey: intelCfg.apiKey }) : null,
          decisionClient: liveDecisionClient,
          intelModel: intelCfg?.model || DEFAULT_INTEL_MODEL,
          cookie: options.cookie,
        });

  console.log('=== Phase 1 Multi-Agent Pre-Extracted Intelligence & Proof Cropper ===');
  console.log(`Mode:           ${options.mode}${options.mode === 'plans_only' ? ' (all master & floor plans only; brochures & non-plans skipped)' : options.mode === 'deep' ? ' (all docs, all pages, all plans, project images & cross-doc synthesis)' : ''}`);
  console.log(`Provider/Model: ${intelCfg ? `${intelCfg.provider} / ${intelCfg.model}` : 'none (geo only)'}`);
  console.log(`Domains:        ${options.domains.join(', ')}`);
  console.log(`Caps:           plans=${options.maxPlans}, docs=${options.maxDocs}, pages/doc=${options.maxPagesPerDoc ?? 'all'}, images=${options.maxImages}`);
  console.log(`Session cookie: ${options.cookie?.trim() ? 'configured' : 'none (public rate limits apply)'}`);
  if (options.projects) {
    console.log(`Target IDs:     ${options.projects.join(', ')}`);
  } else {
    console.log(`Tiers:          ${options.tiers.join(', ')} (limit=${options.limit ?? 'all'}, offset=${options.offset})`);
  }
  if (options.resume) {
    console.log(`Resuming CSV:   ${options.resume}`);
  }

  const started = analyzer.start({
    mode: options.mode,
    tiers: options.tiers,
    domains: options.domains,
    maxProjects: options.limit,
    offset: options.offset,
    maxPlansPerProject: options.maxPlans,
    maxDocsPerProject: options.maxDocs,
    maxPagesPerDoc: options.maxPagesPerDoc,
    maxProjectImages: options.maxImages,
    resumeCsv: options.resume,
    projectIds: options.projects,
    projectsFile: options.input,
  });

  await analyzer.waitFor(started.id);
  const finalJob = analyzer.get(started.id);

  const r = finalJob.tokenUsage?.reasoning;
  const d = finalJob.tokenUsage?.decisions;
  const combinedTotal = finalJob.tokenUsage?.totalTokens ?? ((finalJob.totalInputTokens || 0) + (finalJob.totalOutputTokens || 0));
  const fmtByModel = (byModel = {}) => Object.entries(byModel).map(([m, u]) => `${m}: ${u.totalTokens.toLocaleString()}`).join(', ');
  const printTokenBreakdown = () => {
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
  };

  if (finalJob.status !== 'completed') {
    printTokenBreakdown();
    throw new Error(`Extraction job ended with status="${finalJob.status}": ${finalJob.error || 'unknown error'}`);
  }

  const s = finalJob.stats;
  console.log('\n=== Multi-Agent Intelligence Extraction Summary ===');
  console.log(`Master CSV:        reports/${finalJob.csvPath}`);
  console.log(`Project Rollup:    reports/${finalJob.summaryCsvPath}`);
  console.log(`Projects scanned:  ${finalJob.projectsCompleted} (resumed: ${finalJob.projectsResumed})`);
  console.log(`Total insights:    ${s.totalFacts}`);
  console.log(`  RISK:            ${s.riskCount}`);
  console.log(`  WATCH:           ${s.watchCount}`);
  console.log(`  GOOD:            ${s.goodCount}`);
  console.log(`  INFO / MISSING:  ${s.infoCount + s.missingCount}`);
  console.log(`Proof PNG crops:   ${s.proofCropsCount}`);
  if (finalJob.pagesTotal > 0) console.log(`PDF pages read:    ${finalJob.pagesCompleted}/${finalJob.pagesTotal}`);
  printTokenBreakdown();
  console.log(`By Specialist:     ${JSON.stringify(s.byAgent)}`);
  console.log(`By Domain:         ${JSON.stringify(s.byDomain)}`);
  if (finalJob.warnings?.length) console.log(`Incomplete checks: ${finalJob.warnings.length} (see extraction warnings above)`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
